import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, RESTJSONErrorCodes,
  type Client, type Message,
} from "discord.js";
import type { GuildSettings, Ticket } from "../db/repositories.js";
import { closeTicket, deleteArchivedChannel, type TicketStore } from "../interactions/tickets.js";
import { publish } from "./inboxBus.js";

export function recordTicketMessage(store: TicketStore, message: Pick<Message, "guildId" | "channelId" | "author" | "createdTimestamp">) {
  if (!message.guildId || message.author.bot) return;
  store.tickets.recordMessage(message.guildId, message.channelId, message.author.id,
    new Date(message.createdTimestamp).toISOString());
}

export type QueueTicket = Pick<Ticket, "status" | "created_at" | "last_opener_message_at" |
  "last_staff_message_at" | "first_response_at" | "claimed_by">;

export function queueState(ticket: QueueTicket, slaMinutes: number, now: number) {
  const created = ticket.created_at * 1000;
  const opener = ticket.last_opener_message_at ? Date.parse(ticket.last_opener_message_at) : created;
  const staff = ticket.last_staff_message_at ?? ticket.first_response_at;
  const waiting = !staff || opener > Date.parse(staff);
  const overdue = ticket.status === "open" && !ticket.first_response_at && !staff
    && slaMinutes > 0 && now - created >= slaMinutes * 60_000;
  // A reminder from the opener does not shorten the initial wait.
  const since = staff ? opener : created;
  return { waiting, overdue, waiting_ms: waiting ? Math.max(0, now - since) : 0 };
}

export function dueActions(ticket: Ticket, settings: GuildSettings, now: number) {
  const age = now - ticket.created_at * 1000;
  const idle = ticket.last_opener_message_at ? now - Date.parse(ticket.last_opener_message_at) : age;
  const open = ticket.status === "open";
  return {
    alert: !ticket.sla_alerted_at && queueState(ticket, settings.sla_alert_minutes, now).overdue,
    warn: open && !ticket.inactivity_warned_at && settings.inactivity_warn_hours > 0
      && idle >= settings.inactivity_warn_hours * 3_600_000,
    close: open && !!ticket.inactivity_warned_at && settings.inactivity_close_hours > 0
      && now - Date.parse(ticket.inactivity_warned_at) >= settings.inactivity_close_hours * 3_600_000,
  };
}

async function processTicket(client: Client<true>, store: TicketStore, row: Ticket) {
  const guild = client.guilds.cache.get(row.guild_id);
  if (!guild || guild.available === false || !store.servers.approved(guild.id)) return;
  const initial = store.settings.get(row.guild_id);
  const scheduled = initial && Object.values(dueActions(row, initial, Date.now())).some(Boolean);
  if (!scheduled && guild.channels.cache.has(row.channel_id)) return;
  // A ticket channel may have been removed while Relay was offline. A cache
  // miss alone (or losing access to the channel) does not confirm deletion.
  let channel;
  try {
    channel = await guild.channels.fetch(row.channel_id);
  } catch (error) {
    if ((error as { code?: number })?.code !== RESTJSONErrorCodes.UnknownChannel) throw error;
    await store.run(null, row.channel_id, async () => {
      if (store.tickets.close(row.channel_id, "Ticket channel deleted in Discord", client.user.id)) {
        publish(row, { kind: "status", status: "closed", claimed_by: row.claimed_by });
      }
    });
    return;
  }
  if (!scheduled || channel?.type !== ChannelType.GuildText) return;
  const ticket = store.tickets.get(row.channel_id);
  const settings = store.settings.get(row.guild_id);
  if (ticket?.status !== "open" || !settings) return;
  const type = ticket.ticket_type_id ? store.ticketTypes.get(row.guild_id, ticket.ticket_type_id) : undefined;
  const role = type?.staff_role_id ?? settings.staff_role_id;
  const due = dueActions(ticket, settings, Date.now());
  const log = settings.ticket_log_channel_id;
  if (due.close && log) {
    return store.run(null, channel.id, () => closeTicket({ guild, client, user: client.user },
      store, ticket, channel, log, type?.name || "General Support", "Closed automatically due to inactivity",
      settings.dm_transcript_to_opener === 1,
      () => {
        const latest = store.tickets.get(channel.id);
        const config = store.settings.get(row.guild_id);
        return !!config && !!latest && latest.inactivity_warned_at === ticket.inactivity_warned_at &&
          dueActions(latest, config, Date.now()).close;
      }));
  }
  if (due.alert && role && role !== guild.id) {
    const alert = await channel.send({
      content: `<@&${role}>`, allowedMentions: { roles: [role] },
      embeds: [new EmbedBuilder().setColor(0xf4b942).setTitle(`Ticket #${ticket.id} needs a first response`)],
    });
    const latest = store.settings.get(row.guild_id);
    if (!latest || !dueActions(ticket, latest, Date.now()).alert ||
        !store.tickets.markAlert(ticket.id, new Date().toISOString()).changes) await alert.delete();
  }
  const current = store.tickets.get(channel.id);
  const timers = store.settings.get(row.guild_id);
  if (!current || !timers || !dueActions(current, timers, Date.now()).warn) return;
  const warning = await channel.send({
    content: `<@${ticket.opener_id}>`, allowedMentions: { users: [ticket.opener_id] },
    embeds: [new EmbedBuilder().setColor(0xf4b942).setTitle("Still need help?")
      .setDescription("Reply or select Keep Open to reset the inactivity timer." +
        (timers.inactivity_close_hours > 0 ? ` Otherwise this ticket closes in ${timers.inactivity_close_hours}h.` : ""))],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`ticket:keep_open:${ticket.id}`).setLabel("Keep Open").setStyle(ButtonStyle.Secondary),
    )],
  });
  // Compare opener messages and warnings on Discord's clock. A reply can
  // predate the HTTP acknowledgement even when sent after the warning.
  const warnedAt = new Date(warning.createdTimestamp).toISOString();
  const latest = store.settings.get(row.guild_id);
  if (!latest || latest.inactivity_close_hours !== timers.inactivity_close_hours ||
      !dueActions(current, latest, Date.now()).warn ||
      !store.tickets.markWarning(current, warnedAt).changes) await warning.delete();
}

export async function runTicketSla(client: Client<true>, store: TicketStore, stop?: AbortSignal) {
  for (const ticket of store.tickets.pendingDeletes()) {
    if (stop?.aborted) return;
    const guild = client.guilds.cache.get(ticket.guild_id);
    if (!guild || guild.available === false) continue;
    await store.run(null, ticket.channel_id, () => deleteArchivedChannel(store, ticket,
      () => guild.channels.fetch(ticket.channel_id, { force: true })));
  }
  for (const ticket of store.tickets.active()) {
    if (stop?.aborted) return;
    try {
      await processTicket(client, store, ticket);
    } catch (error) {
      console.warn(`SLA action failed for ticket #${ticket.id}`, error instanceof Error ? error.message : "Unknown error");
    }
  }
}

export function startTicketSla(client: Client<true>, store: TicketStore) {
  let pending: Promise<void> | undefined;
  const stop = new AbortController();
  const timer = setInterval(() => {
    pending ??= runTicketSla(client, store, stop.signal).catch(error => console.error("SLA scan failed", error))
      .finally(() => { pending = undefined; });
  }, 60_000);
  return async () => {
    clearInterval(timer);
    stop.abort();
    await pending;
  };
}
