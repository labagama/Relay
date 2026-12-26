import { indexTranscript } from "../services/transcriptSearch.js";
import { serverRepository } from "../db/servers.js";
import { selfRoleRepository } from "../db/selfRoles.js";
import { noteItem, publish } from "../services/inboxBus.js";
import { setTimeout as delay } from "node:timers/promises";
import type Database from "better-sqlite3";
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, type ButtonInteraction, ButtonStyle,
  ChannelType, type ChatInputCommandInteraction, EmbedBuilder, MessageFlags, OverwriteType,
  type Guild, type GuildBasedChannel, type GuildMember, type Message, type TextChannel, type ModalSubmitInteraction, type StringSelectMenuInteraction,
  LabelBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, PermissionFlagsBits,
  RESTJSONErrorCodes,
} from "discord.js";
import { createRepositories, type Ticket } from "../db/repositories.js";
import type { TicketType } from "../db/ticketTypes.js";
import { saveTranscript, discardTranscript, buildTranscript, type FormAnswer, type TranscriptMessage } from "../services/transcript.js";

type Interaction = ButtonInteraction<"cached"> | ChatInputCommandInteraction<"cached">
  | StringSelectMenuInteraction<"cached"> | ModalSubmitInteraction<"cached">;
const ephemeral = { flags: MessageFlags.Ephemeral } as const;

function clip(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

// Leave space for the title, mentions and a later claim footer, even with five answers.
const answerLimit = 900;
const claimFooterLimit = 64;

function questions(type: TicketType) {
  return type.form_questions.slice(0, 5).map((question, index) => ({
    ...question, id: `answer:${index}`,
    label: clip(question.label.trim(), 45) || `Question ${index + 1}`,
  }));
}

export function intakeModal(type: TicketType) {
  const fields = questions(type);
  if (!fields.length) return undefined;
  const modal = new ModalBuilder().setCustomId(`ticket:modal:${type.id}`)
    .setTitle(clip(type.name.trim(), 45) || "Open ticket");
  for (const field of fields) {
    const input = new TextInputBuilder().setCustomId(field.id).setRequired(field.required ?? true)
      .setStyle(field.style === "paragraph" ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setMaxLength(answerLimit);
    const placeholder = clip(field.placeholder?.trim() || "", 100);
    if (placeholder) input.setPlaceholder(placeholder);
    modal.addLabelComponents(new LabelBuilder().setLabel(field.label).setTextInputComponent(input));
  }
  return modal;
}

export function closeModal(id: number) {
  return new ModalBuilder().setTitle("Close ticket").setCustomId(`ticket:close_modal:${id}`)
    .addLabelComponents(new LabelBuilder().setLabel("Close Reason").setTextInputComponent(
      new TextInputBuilder().setCustomId("reason").setRequired(false)
        .setStyle(TextInputStyle.Paragraph).setMaxLength(1024),
    ));
}

export function canClose(isStaff: boolean, isOpener: boolean, allowOpenerClose: boolean) {
  return isStaff || (isOpener && allowOpenerClose);
}

const access = ["ViewChannel", "ReadMessageHistory", "SendMessages", "AttachFiles"] as const;

export function createTicketStore(db: Database.Database, options: { dataDir: string; publicUrl?: string; dashboardEnabled?: boolean; ownerIds?: readonly string[] } = { dataDir: "./data" }) {
  // Serialize overlapping Discord operations without holding a transaction across awaits.
  // Temporary locks disappear on disconnect. Ticket state lives in the persistent tables.
  db.exec("CREATE TEMP TABLE IF NOT EXISTS ticket_operations (key TEXT PRIMARY KEY)");
  const acquire = db.prepare("INSERT OR IGNORE INTO ticket_operations (key) VALUES (?)");
  const release = db.prepare("DELETE FROM ticket_operations WHERE key = ?");
  const insert = db.prepare<[string, string, string, number, string, string], Ticket>(`
    INSERT INTO tickets (guild_id, channel_id, opener_id, ticket_type_id, form_answers_json, sla_target_minutes)
    VALUES (?, ?, ?, ?, ?, COALESCE((SELECT sla_alert_minutes FROM guild_settings WHERE guild_id=?),0)) RETURNING *
  `);
  const latest = db.prepare<[string, string], Pick<Ticket, "created_at" | "channel_id" | "status">>(`
    SELECT created_at, channel_id, status FROM tickets
    WHERE guild_id = ? AND opener_id = ? ORDER BY created_at DESC LIMIT 1
  `);
  const discardFailed = db.prepare("DELETE FROM tickets WHERE channel_id = ? AND status = 'open'");
  const archive = db.prepare(`
    UPDATE tickets SET status = 'closed', closed_at = unixepoch(), channel_delete_at = unixepoch()+5,
      transcript_token = ?, closed_by = ?, close_reason = ?
    WHERE channel_id = ? AND status = 'open'
  `);
  return {
    ...createRepositories(db),
    selfRoles: selfRoleRepository(db),
    servers: serverRepository(db, options.ownerIds),
    dataDir: options.dataDir, publicUrl: options.publicUrl,
    dashboardUrl: options.dashboardEnabled ? options.publicUrl : undefined,
    cooldownMessage(guild: string, opener: string) {
      const ticket = latest.get(guild, opener);
      if (!ticket) return;
      const retryAt = ticket.created_at + 5 * 60;
      if (Date.now() >= retryAt * 1000) return;
      const link = ticket.status === "open" ? ` Your latest ticket is in <#${ticket.channel_id}>.` : "";
      return `You can open another ticket <t:${retryAt}:R>.${link}`;
    },
    discardFailed: (channel: string) => discardFailed.run(channel),
    open: (guild: string, channel: string, opener: string, type: number, answers: FormAnswer[]) =>
      insert.get(guild, channel, opener, type, JSON.stringify(answers), guild)!,
    indexTranscript: (id: number, token: string, messages: TranscriptMessage[]) =>
      indexTranscript(db, id, token, messages.map(message => message.content)),
    archive: (channel: string, token: string, closer: string, reason: string) =>
      archive.run(token, closer, reason, channel).changes === 1,
    async run(i: Interaction | null, key: string, operation: () => Promise<void>) {
      if (!acquire.run(key).changes) {
        await i?.editReply("A ticket action is already in progress. Try again shortly.");
        return;
      }
      try {
        await operation();
      } finally {
        release.run(key);
      }
    },
  };
}

export type TicketStore = ReturnType<typeof createTicketStore>;

export function isPrivateTicketLog(guild: Guild, channel: TextChannel, tickets: TicketStore["tickets"]) {
  return !tickets.get(channel.id) && channel.permissionsFor(guild.roles.everyone)?.has("ViewChannel") === false;
}

export class TicketCloseError extends Error {}

async function openTicket(i: Interaction, store: TicketStore, category: string, staff: string,
  type: TicketType, answers: FormAnswer[]) {
  const cooldown = store.cooldownMessage(i.guildId, i.user.id);
  if (cooldown) {
    await i.editReply(cooldown);
    return;
  }
  if (i.guild.channels.cache.get(category)?.type !== ChannelType.GuildCategory || !i.guild.roles.cache.has(staff)) {
    await i.editReply("The ticket category or staff role is unavailable. Ask an administrator to update it.");
    return;
  }
  const slug = type.slug.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 50) || "support";
  const username = i.user.username.toLowerCase().replace(/[^a-z0-9_-]/g, "") || "user";
  const channel = await i.guild.channels.create({
    name: `ticket-${slug}-${username}-${i.id.slice(-6)}`,
    type: ChannelType.GuildText,
    parent: category,
    permissionOverwrites: [
      { id: i.guildId, type: OverwriteType.Role, deny: ["ViewChannel"] },
      { id: staff, type: OverwriteType.Role, allow: [...access] },
      { id: i.user.id, type: OverwriteType.Member, allow: [...access] },
      // Discord rejects ManageRoles here unless the bot is an administrator. Its server role already covers it.
      { id: i.client.user.id, type: OverwriteType.Member, allow: [...access, "ManageChannels", "EmbedLinks"] },
    ],
  });
  try {
    const ticket = store.open(i.guildId, channel.id, i.user.id, type.id, answers);
    const intro = `Welcome, <@${i.user.id}> · Staff <@&${staff}>`;
    const welcome = type.welcome_message || "Share the details of your request here.";
    const controls = new EmbedBuilder().setColor(0x111114).setTitle(clip(`#${ticket.id} · ${type.name}`, 160))
      .addFields(answers.map(({ label, answer }) => ({ name: label, value: answer || "No answer" })));
    const description = intro + "\n\n" + welcome;
    const fits = description.length <= 4096 && controls.length + description.length + claimFooterLimit <= 6000;
    await channel.send({
      embeds: [controls.setDescription(fits ? description : intro)],
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("ticket:claim").setStyle(ButtonStyle.Secondary).setLabel("Claim"),
        new ButtonBuilder().setCustomId("ticket:close").setStyle(ButtonStyle.Danger).setLabel("Close"),
      )],
    });
    if (!fits) await channel.send({ embeds: [new EmbedBuilder().setColor(0x111114).setDescription(welcome)] });
  } catch (error) {
    store.discardFailed(channel.id);
    try {
      await channel.delete();
    } catch {
      console.warn(`Could not remove incomplete ticket channel ${channel.id}.`);
    }
    throw error;
  }
  await i.editReply(`Your ticket is ready in <#${channel.id}>.`);
}

async function history(channel: TextChannel) {
  const messages: TranscriptMessage[] = [];
  let before: string | undefined;
  while (true) {
    const page = await channel.messages.fetch({ limit: 100, before, cache: false });
    for (const m of page.values()) {
      messages.push({
        author: m.author.tag, avatar: m.author.displayAvatarURL({ size: 64 }), nickname: m.member?.nickname, timestamp: m.createdTimestamp,
        content: m.content || m.embeds.map(e => [e.title, e.description].filter(Boolean).join("\n")).join("\n"),
        attachments: m.attachments.map(({ name, url }) => ({ name, url })),
      });
    }
    if (page.size < 100) break;
    const cursor = page.lastKey();
    if (!cursor || cursor === before) throw new TicketCloseError("Could not retrieve the complete ticket history.");
    before = cursor;
  }
  return messages.reverse();
}

// Managers and the ticket's staff role can own it, as long as they can use the channel.
export function canOwn(store: TicketStore, guild: Guild, ticket: Ticket, channel: TextChannel, member: GuildMember) {
  const type = ticket.ticket_type_id ? store.ticketTypes.get(guild.id, ticket.ticket_type_id) : undefined;
  const role = type?.staff_role_id ?? store.settings.get(guild.id)?.staff_role_id;
  return !member.user?.bot && (member.permissions.has(PermissionFlagsBits.ManageGuild) ||
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    (!!role && role !== guild.id && member.roles.cache.has(role))) &&
    channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ReadMessageHistory]) === true;
}

// Called inside the same channel lock as close, including Discord display updates.
export async function updateOwnership(store: TicketStore, ticket: Ticket, guild: Guild, channel: TextChannel,
  actor: { id: string; tag: string }, owner: string | null, summary?: string | null, controls?: Message, mentions: string[] = []) {
  let tag = owner;
  let version = ticket.owner_version;
  if (owner !== ticket.claimed_by) {
    if (owner) {
      const member = await guild.members.fetch({ user: owner, force: true }).catch(() => null);
      if (!member || member.id !== owner || !canOwn(store, guild, ticket, channel, member)) {
        return { error: "Choose a server staff member with access to this ticket.", status: 400 } as const;
      }
      tag = member.user?.tag ?? owner;
    }
    const change = store.tickets.changeOwner(ticket, actor, owner, summary, mentions);
    if (!change) return { error: "Ticket ownership changed. Refresh and try again.", status: 409 } as const;
    version = change.version;
    if (change.note) publish(ticket, noteItem(change.note, mentions));
  } else if (owner) {
    tag = guild.members.cache.get(owner)?.user.tag ?? owner;
  }

  let synced = false;
  try {
    const message = controls ?? (await channel.messages.fetch({ after: "0", limit: 10 })).find(m =>
      m.author.id === guild.client.user.id && m.embeds[0]?.title?.startsWith(`#${ticket.id} · `));
    if (message?.embeds[0]) {
      const embed = EmbedBuilder.from(message.embeds[0])
        .setFooter(tag ? { text: clip(`Claimed by ${tag}`, claimFooterLimit) } : null);
      await message.edit({ embeds: [embed] });
      store.tickets.ownerSynced(ticket, version);
      synced = true;
    }
  } catch {
    console.warn(`Could not update the Discord controls for ticket #${ticket.id}.`);
  }
  publish(ticket, { kind: "status", status: "open", claimed_by: owner });
  return { ok: true, synced } as const;
}

// Archiving and marking the channel for deletion are one SQLite update. A
// restart or Discord outage during the five-second grace period is recoverable.
export async function deleteArchivedChannel(store: TicketStore, ticket: Pick<Ticket, "id" | "channel_id">,
  resolve: () => Promise<GuildBasedChannel | null>) {
  try {
    const channel = await resolve();
    if (channel?.id !== ticket.channel_id || channel.type !== ChannelType.GuildText) return;
    await channel.delete();
  } catch (error) {
    if ((error as { code?: number })?.code !== RESTJSONErrorCodes.UnknownChannel) {
      console.warn(`Could not delete archived ticket channel #${ticket.id}. Will retry.`);
      return;
    }
  }
  store.tickets.channelDeleted(ticket.id);
}

export async function closeTicket(i: Pick<Interaction, "guild" | "client"> & { user: { id: string; tag: string } } & Partial<Pick<Interaction, "editReply">>, store: TicketStore, ticket: Ticket, channel: TextChannel,
  logId: string, type: string, reason: string, dm: boolean, stillDue: () => boolean = () => true) {
  const log = await i.guild.channels.fetch(logId, { force: true });
  if (log?.type !== ChannelType.GuildText || log.id === channel.id ||
      !isPrivateTicketLog(i.guild, log, store.tickets)) {
    if (!i.editReply) throw new TicketCloseError("Configure a private ticket log with /setup tickets before closing.");
    await i.editReply("Configure a private ticket log with /setup tickets before closing.");
    return;
  }
  if (!channel.permissionsFor(i.client.user)?.has(["ViewChannel", "ReadMessageHistory", "ManageChannels"])) {
    if (!i.editReply) throw new TicketCloseError("Relay needs access to ticket history and Manage Channels before closing.");
    await i.editReply("Relay needs access to ticket history and Manage Channels before closing.");
    return;
  }
  const messages = await history(channel);
  if (!stillDue()) return;
  const html = buildTranscript({
    id: ticket.id, channel: channel.name, type, opener: i.client.users.cache.get(ticket.opener_id)?.tag ?? ticket.opener_id,
    closedBy: i.user.tag, reason, answers: JSON.parse(ticket.form_answers_json),
  }, messages);
  const summary = new EmbedBuilder().setColor(0x111114).setTitle(`Ticket #${ticket.id} closed`)
    .addFields(
      { name: "Ticket type", value: clip(type, 256) },
      { name: "Opened by", value: `<@${ticket.opener_id}>`, inline: true },
      { name: "Closed by", value: `<@${i.user.id}>`, inline: true },
      { name: "Claimed by", value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : "Unclaimed", inline: true },
      { name: "Reason", value: reason },
    ).setTimestamp();
  const token = await saveTranscript(store.dataDir, html);
  let archived = false;
  let entry: Message | undefined;
  try {
    const payload = {
      embeds: [summary],
      ...(store.publicUrl ? {
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("View Transcript")
            .setURL(`${store.publicUrl}/t/${token}`),
        )],
      } : { files: [new AttachmentBuilder(Buffer.from(html), { name: `ticket-${ticket.id}-transcript.html` })] }),
    };
    if (!stillDue()) return;
    if (store.settings.get(ticket.guild_id)?.ticket_log_channel_id !== log.id ||
        !isPrivateTicketLog(i.guild, log, store.tickets)) {
      throw new TicketCloseError("The ticket log changed during closing. Check settings and try again.");
    }
    entry = await log.send(payload);
    if (!stillDue()) return;
    archived = store.archive(channel.id, token, i.user.id, reason);
    if (!archived) return;
    try {
      store.indexTranscript(ticket.id, token, messages);
    } catch {
      console.warn(`Could not index ticket #${ticket.id}. Background indexing will retry.`);
    }
    publish(ticket, { kind: "status", status: "closed", claimed_by: ticket.claimed_by });
    if (dm) await i.client.users.send(ticket.opener_id, payload).catch(() => {});
  } finally {
    if (!archived) {
      await discardTranscript(store.dataDir, token).catch(() => console.warn(`Could not remove unused transcript for ticket #${ticket.id}.`));
      if (entry) await entry.delete();
    }
  }
  try {
    await channel.send("Transcript archived. This channel will be deleted in 5 seconds.");
  } catch {
    console.warn(`Could not send closing notice for ticket #${ticket.id}.`);
  }
  await i.editReply?.("Ticket closed.").catch(() => {});
  await delay(5000);
  await deleteArchivedChannel(store, ticket, async () => channel);
}

export async function handleTicket(
  i: ButtonInteraction | ChatInputCommandInteraction | StringSelectMenuInteraction | ModalSubmitInteraction,
  store: TicketStore,
) {
  // Re-send the original menu after acknowledgement to clear Discord's local selection.
  const resetMenu = async () => {
    if (!i.isStringSelectMenu() || i.customId !== "ticket:select") return;
    try {
      await i.message.edit({ components: i.message.components });
    } catch (error) {
      console.warn("Could not reset ticket menu", error);
    }
  };
  const reject = async (content: string) => {
    await i.reply({ ...ephemeral, content });
    await resetMenu();
  };
  if (!i.inCachedGuild()) return reject("Tickets are only available in a server.");
  if (i.isButton() && i.customId.startsWith("ticket:keep_open:")) {
    const ticket = store.tickets.get(i.channelId);
    if (ticket?.status !== "open" || ticket.guild_id !== i.guildId ||
        i.customId !== `ticket:keep_open:${ticket.id}` || ticket.opener_id !== i.user.id) {
      return reject("Only the opener of this active ticket can keep it open.");
    }
    await i.deferReply(ephemeral);
    const reset = store.tickets.keepOpen(ticket.id, new Date().toISOString());
    const button = new ButtonBuilder().setCustomId(i.customId).setLabel("Keep Open")
      .setStyle(ButtonStyle.Secondary).setDisabled(true);
    await i.message.edit({ components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)] });
    await i.editReply(reset ? "Ticket kept open. Your inactivity timer has reset." : "This warning is no longer active.");
    return;
  }
  const settings = store.settings.get(i.guildId);
  const log = settings?.ticket_log_channel_id;
  if (!log) return reject("Have an administrator run /setup tickets first.");

  const selected = i.isStringSelectMenu() && i.customId === "ticket:select" ? i.values[0]
    : i.isButton() ? /^ticket:open:(\d+)$/.exec(i.customId)?.[1]
    : i.isModalSubmit() ? /^ticket:modal:(\d+)$/.exec(i.customId)?.[1] : undefined;
  const legacy = i.isButton() && i.customId === "ticket:open";
  if (selected || legacy) {
    const type = legacy ? store.ticketTypes.list(i.guildId).find(t => t.slug === "general-support")
      : store.ticketTypes.get(i.guildId, Number(selected));
    if (!type) return reject("This ticket type is no longer available.");
    const category = type.category_id ?? settings.ticket_category_id;
    const staff = type.staff_role_id ?? settings.staff_role_id;
    if (!category) return reject("Ask an administrator to configure a ticket category.");
    if (!staff || staff === i.guildId) return reject("Ask an administrator to configure a dedicated staff role.");
    const cooldown = store.cooldownMessage(i.guildId, i.user.id);
    if (cooldown) return reject(cooldown);
    const answers: FormAnswer[] = [];
    if (i.isModalSubmit()) {
      const fields = questions(type);
      if (!fields.length || fields.length !== i.fields.fields.size) return reject("Form changed. Open the panel again.");
      for (const field of fields) {
        if (!i.fields.fields.has(field.id)) return reject("Form changed. Open the panel again.");
        const answer = i.fields.getTextInputValue(field.id).trim();
        if ((!answer && field.required !== false) || answer.length > answerLimit) {
          return reject("Invalid response. Please open the form again.");
        }
        answers.push({ label: field.label, answer });
      }
    } else {
      const modal = intakeModal(type);
      if (modal) {
        await i.showModal(modal);
        return resetMenu();
      }
    }
    await i.deferReply(ephemeral);
    void resetMenu();
    return store.run(i, `open:${i.guildId}:${i.user.id}`, () => openTicket(i, store, category, staff, type, answers));
  }
  const channel = i.channel;
  if (channel?.type !== ChannelType.GuildText) return reject("This channel is not an active ticket.");
  const ticket = store.tickets.get(channel.id);
  if (ticket?.status !== "open" || ticket.guild_id !== i.guildId) return reject("This channel is not an active ticket.");
  const type = ticket.ticket_type_id ? store.ticketTypes.get(i.guildId, ticket.ticket_type_id) : undefined;
  const staff = type?.staff_role_id ?? settings.staff_role_id;
  const isStaff = i.memberPermissions.has(PermissionFlagsBits.Administrator)
    || (!!staff && staff !== i.guildId && i.member.roles.cache.has(staff));
  const opener = i.user.id === ticket.opener_id;
  const canClaim = i.isButton() && i.customId === "ticket:claim" &&
    (isStaff || i.memberPermissions.has(PermissionFlagsBits.ManageGuild));
  if (!canClaim && !isStaff && !opener) return reject("Only the ticket opener or staff can manage this ticket.");
  const closing = i.isButton() ? i.customId === "ticket:close" || i.customId === "ticket:close_confirm"
    : i.isModalSubmit() ? i.customId === `ticket:close_modal:${ticket.id}`
    : i.isChatInputCommand() && i.options.getSubcommand() === "close";
  if (closing) {
    if (!canClose(isStaff, opener, type?.allow_opener_close !== 0)) return reject("Only staff can close this ticket.");
    if (i.isButton() && i.customId === "ticket:close") {
      await i.showModal(closeModal(ticket.id));
      return;
    }
  }
  await i.deferReply(ephemeral);
  await store.run(i, channel.id, async () => {
    const current = store.tickets.get(channel.id);
    if (current?.status !== "open") {
      await i.editReply("This ticket is already closed.");
      return;
    }
    if (i.isButton() && i.customId === "ticket:claim") {
      if (!canClaim) {
        await i.editReply("Only staff can claim tickets.");
        return;
      }
      if (current.owner_version !== ticket.owner_version) {
        await i.editReply("Ticket ownership changed. Check the current owner and try again.");
        return;
      }
      if (ticket.claimed_by && ticket.claimed_by !== i.user.id) {
        await i.editReply("Another staff member already claimed this ticket.");
        return;
      }
      const result = await updateOwnership(store, ticket, i.guild, channel, i.user, i.user.id, null, i.message);
      await i.editReply(result.error ?? (result.synced ? "Ticket claimed." :
        "Ticket claimed. Click Claim again to retry updating Discord."));
    } else if (closing) {
      const reason = i.isModalSubmit() ? i.fields.getTextInputValue("reason")
        : i.isChatInputCommand() ? i.options.getString("reason") : null;
      await closeTicket(i, store, current, channel, log, type?.name || "General Support",
        clip(reason?.trim() || "No reason provided", 1024), settings.dm_transcript_to_opener === 1);
    } else if (i.isChatInputCommand()) {
      const user = i.options.getUser("user", true);
      if (user.id === ticket.opener_id || user.id === i.client.user.id) {
        await i.editReply("The opener and Relay must retain access.");
        return;
      }
      if (i.options.getSubcommand() === "add") {
        await channel.permissionOverwrites.edit(user, {
          ViewChannel: true, ReadMessageHistory: true, SendMessages: true, AttachFiles: true,
        });
        await i.editReply("Member added.");
      } else {
        await channel.permissionOverwrites.delete(user);
        await i.editReply("Individual access removed. Staff retain role access.");
      }
    } else {
      await i.editReply("Unknown ticket action.");
    }
  });
}
