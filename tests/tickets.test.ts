import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ButtonStyle, ChannelType, Collection, MessageFlags, TextInputStyle, type Guild } from "discord.js";
import { setup } from "../src/commands/setup.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { canClose, closeModal, createTicketStore, handleTicket, intakeModal } from "../src/interactions/tickets.js";
import { publishPanel } from "../src/services/panels.js";
import { runTicketSla } from "../src/services/ticketSla.js";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

function fixture(publicUrl?: string, persist = false) {
  const dataDir = mkdtempSync(".ticket-test-");
  const db = openDatabase(persist ? dataDir : ":memory:");
  onTestFinished(() => {
    if (db.open) db.close();
    rmSync(dataDir, { recursive: true });
  });
  const store = createTicketStore(db, { dataDir, publicUrl });
  store.settings.upsert({ guild_id: "g", ticket_category_id: "category", ticket_log_channel_id: "log",
    staff_role_id: "staff", dm_transcript_to_opener: 1 });
  const type = store.ticketTypes.list("g")[0];
  const log = { id: "log", type: ChannelType.GuildText, isSendable: () => true,
    permissionsFor: () => ({ has: () => false }), send: vi.fn().mockResolvedValue({ id: "message" }) };
  const channel = { id: "ticket", name: "support", type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }), send: vi.fn(), delete: vi.fn(),
    messages: { fetch: async () => new Map() } };
  const guild = { id: "g", roles: { cache: new Set(["staff", "team"]) }, channels: {
    fetch: async () => log, create: vi.fn().mockResolvedValue(channel),
    cache: new Map(["category", "override"].map(id => [id, { type: ChannelType.GuildCategory }])),
  } };
  const dm = vi.fn().mockRejectedValue(new Error("DM disabled"));
  const interaction = {
    message: { components: [{ components: [{ customId: "ticket:select" }] }], edit: vi.fn() },
    inCachedGuild: () => true, guildId: "g", guild, channel, user: { id: "u", username: "Alex", tag: "alex" },
    id: "123456", client: { user: { id: "bot" }, users: { cache: new Map(), send: dm } },
    memberPermissions: { has: () => false }, member: { roles: { cache: new Set<string>() } },
    reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn().mockResolvedValue(undefined), showModal: vi.fn(),
  };
  function run(kind: string, customId: string, values: Record<string, string> = {}) {
    return handleTicket({
      ...interaction, customId, values: [String(type.id)], isStringSelectMenu: () => kind === "select",
      isModalSubmit: () => kind === "modal", isButton: () => kind === "button", isChatInputCommand: () => kind === "slash",
      options: { getSubcommand: () => "close", getString: () => values.reason },
      fields: { fields: new Map(Object.entries(values)), getTextInputValue: (id: string) => values[id] },
    } as unknown as Parameters<typeof handleTicket>[0], store);
  }
  return { db, type, store, interaction, run, log, channel, guild, dm };
}

it("bounds serialized titles, labels, IDs, placeholders and inputs even for oversized Unicode forms", () => {
  const { type } = fixture();
  expect(intakeModal(type)).toBeUndefined();
  const long = "😀".repeat(80);
  const form_questions = Array.from({ length: 6 }, () => ({
    label: long, placeholder: long, required: false, style: "paragraph" as const,
  }));
  const modal = intakeModal({ ...type, name: long, form_questions })!.toJSON();
  expect(modal.title).toHaveLength(44);
  expect(modal.custom_id).toBe(`ticket:modal:${type.id}`);
  expect(modal.custom_id.length).toBeLessThanOrEqual(100);
  expect(modal.components).toHaveLength(5);
  modal.components.forEach((field, index) => {
    expect(field).toMatchObject({ label: "😀".repeat(22), component: {
      custom_id: `answer:${index}`, placeholder: "😀".repeat(50), required: false,
      style: TextInputStyle.Paragraph, max_length: 900,
    } });
  });
  expect(intakeModal({ ...type, name: " ", form_questions: [{ label: " ", placeholder: "" }] })!.toJSON())
    .toMatchObject({ title: "Open ticket", components: [{ label: "Question 1", component: {
      required: true, style: TextInputStyle.Short,
    } }] });
  expect(closeModal(9).toJSON()).toMatchObject({ title: "Close ticket", custom_id: "ticket:close_modal:9",
    components: [{ label: "Close Reason", component: { custom_id: "reason", required: false, max_length: 1024 } }] });
});

it("authorizes staff, conditionally authorizes openers and rejects other members", () => {
  for (const enabled of [false, true]) {
    expect(canClose(true, false, enabled)).toBe(true);
    expect(canClose(false, true, enabled)).toBe(enabled);
    expect(canClose(false, false, enabled)).toBe(false);
  }
});

it("respects opener restrictions on legacy close confirmations", async () => {
  const { store, type, run, interaction, channel } = fixture();
  await run("button", "ticket:open:1");
  store.ticketTypes.update({ ...type, allow_opener_close: 0 });
  await run("button", "ticket:close_confirm");
  expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Only staff can close this ticket." }));
  expect(store.tickets.get(channel.id)?.status).toBe("open");
  interaction.member.roles.cache.add("staff");
  await run("button", "ticket:close_confirm");
  expect(store.tickets.get(channel.id)?.status).toBe("closed");
});

it.each(["buttons", "select"] as const)("publishes and persists %s in type order", async layout => {
  const { store, guild, type, log } = fixture();
  store.ticketTypes.update({ ...type, emoji: ":fire:" });
  const { id, ...template } = type;
  const typeIds = [id, ...Array.from({ length: 5 }, (_, n) => store.ticketTypes.create({ ...template, slug: String(n), emoji: n === 0 ? "<a:wave:123456789012345678>" : null }).id)];
  await publishPanel({ guild: guild as unknown as Guild, channelId: log.id, layout, typeIds,
    title: "Help", description: "Choose" }, store);
  expect(store.ticketPanels.list("g")[0]).toMatchObject({ layout, type_ids: typeIds, message_id: "message" });
  const rows = log.send.mock.calls[0][0].components;
  const first = rows[0].toJSON().components[0];
  expect(layout === "buttons" ? first : first.options[0]).toMatchObject({ emoji: { name: "🔥" } });
  const second = layout === "buttons" ? rows[0].toJSON().components[1] : first.options[1];
  expect(second.emoji).toMatchObject({ animated: true, name: "wave", id: "123456789012345678" });
  if (layout === "buttons") {
    expect(rows[0].toJSON().components).toHaveLength(5);
    expect(rows[1].toJSON().components).toMatchObject([{ custom_id: "ticket:open:6" }]);
  } else {
    expect(rows[0].toJSON().components[0]).toMatchObject({ custom_id: "ticket:select",
      options: typeIds.map(value => ({ value: String(value) })) });
  }
});

it("allows another open ticket after five minutes and keeps the cooldown after close", async () => {
  const { db, store, run, interaction, guild } = fixture();
  const first = store.open("g", "first", "u", 1, []);
  const now = vi.spyOn(Date, "now").mockReturnValue((first.created_at + 299) * 1000);
  onTestFinished(() => { now.mockRestore(); });
  await run("button", "ticket:open:1");
  expect(interaction.reply).toHaveBeenCalledWith({
    flags: MessageFlags.Ephemeral,
    content: `You can open another ticket <t:${first.created_at + 300}:R>. Your latest ticket is in <#first>.`,
  });
  expect(guild.channels.create).not.toHaveBeenCalled();
  expect(store.cooldownMessage("other", "u")).toBeUndefined();
  expect(store.cooldownMessage("g", "other")).toBeUndefined();

  now.mockRestore();
  db.prepare("UPDATE tickets SET created_at = unixepoch() - 300 WHERE id = ?").run(first.id);
  await run("select", "ticket:select");
  expect(store.tickets.get("first")?.status).toBe("open");
  expect(store.tickets.get("ticket")?.status).toBe("open");
  store.tickets.close("ticket");
  await run("button", "ticket:open:1");
  expect(guild.channels.create).toHaveBeenCalledTimes(1);
  expect(interaction.reply.mock.lastCall?.[0].content).toMatch(/^You can open another ticket <t:\d+:R>\.$/);
});

it("allows an immediate retry when the welcome message fails", async () => {
  const { channel, run, store } = fixture();
  channel.send.mockRejectedValueOnce(new Error("Send failed"));
  await expect(run("button", "ticket:open:1")).rejects.toThrow("Send failed");
  await run("button", "ticket:open:1");
  expect(store.tickets.get("ticket")?.status).toBe("open");
});

it("rolls back a failed opening even when Discord cannot delete the incomplete channel", async () => {
  const { channel, run, store } = fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  channel.send.mockRejectedValueOnce(new Error("Send failed"));
  channel.delete.mockRejectedValueOnce(new Error("Delete failed"));
  await expect(run("button", "ticket:open:1")).rejects.toThrow("Send failed");
  expect(store.tickets.get(channel.id)).toBeUndefined();
  expect(store.cooldownMessage("g", "u")).toBeUndefined();
});

it("prevents slash setup from saving a log that everyone can read", async () => {
  const { interaction, log, store } = fixture();
  const unsafe = { ...log, id: "public", permissionsFor: () => ({ has: () => true }) };
  await setup.execute({ ...interaction, memberPermissions: { has: () => true }, options: {
    getChannel: (name: string) => name === "log_channel" ? unsafe : { id: "category", type: ChannelType.GuildCategory },
    getRole: () => ({ id: "staff" }),
  } } as never, store);
  expect(store.settings.get("g")?.ticket_log_channel_id).toBe("log");
  expect(interaction.editReply).toHaveBeenCalledWith(expect.stringMatching(/private/i));
});

it("blocks existing log settings pointing at another user's ticket on close", async () => {
  const { store, run, log, channel, interaction } = fixture();
  store.tickets.create("g", log.id, "someone-else");
  await run("button", "ticket:open:1");
  await run("slash", "", { reason: "Done" });
  expect(log.send).not.toHaveBeenCalled();
  expect(store.tickets.get(channel.id)?.status).toBe("open");
  expect(interaction.editReply).toHaveBeenCalledWith(expect.stringMatching(/private/i));
});

it("archives the beginning of a conversation longer than five Discord pages", async () => {
  const { store, run, channel, db } = fixture("https://relay.example");
  const messages = Array.from({ length: 501 }, (_, i) => ({
    id: String(501 - i), author: { tag: "alex", displayAvatarURL: () => "" },
    createdTimestamp: 501 - i, content: "Message " + (501 - i), attachments: new Collection(),
  }));
  const fetch = vi.fn(async ({ before }: { before?: string } = {}) => {
    const page = messages.filter(m => !before || Number(m.id) < Number(before)).slice(0, 100);
    return new Collection(page.map(m => [m.id, m]));
  });
  channel.messages.fetch = fetch;
  await run("button", "ticket:open:1");
  await run("slash", "");
  const token = store.tickets.get(channel.id)?.transcript_token;
  const html = readFileSync(join(store.dataDir, "transcripts", token + ".html"), "utf8");
  expect(db.prepare(`SELECT rowid FROM transcript_search WHERE transcript_search MATCH '"Message 501"'`).pluck().all()).toEqual([1]);
  expect(html).toContain("501 messages");
  expect(html.indexOf("Message 1</p>")).toBeGreaterThan(0);
  expect(html.indexOf("Message 1</p>")).toBeLessThan(html.indexOf("Message 501</p>"));
  expect(fetch).toHaveBeenCalledTimes(6);
});

it("discards uncommitted transcripts if the log post fails, leaving the ticket open", async () => {
  const { store, run, log, channel } = fixture("https://relay.example");
  await run("button", "ticket:open:1");
  log.send.mockRejectedValueOnce(new Error("Cannot post"));
  await expect(run("slash", "")).rejects.toThrow("Cannot post");
  const directory = join(store.dataDir, "transcripts");
  expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
  expect(store.tickets.get(channel.id)?.status).toBe("open");
  expect(channel.delete).not.toHaveBeenCalled();
  await run("slash", "");
  expect(readdirSync(directory)).toHaveLength(1);
});

it.each(["opener replies", "timer disabled"])("withdraws an automatic close interrupted during log delivery when %s", async change => {
  const { store, guild, channel, run, log, interaction, dm } = fixture("https://relay.example");
  await run("button", "ticket:open:1");
  const ticket = store.tickets.get(channel.id)!;
  const settings = store.settings.get("g")!;
  store.settings.upsert({ ...settings, inactivity_warn_hours: 1, inactivity_close_hours: 1 });
  store.tickets.markWarning(ticket, new Date(Date.now() - 3_600_000).toISOString());
  const remove = vi.fn();
  log.send.mockImplementationOnce(async () => {
    if (change === "opener replies") store.tickets.recordMessage("g", channel.id, "u", new Date().toISOString());
    else store.settings.upsert(settings);
    return { delete: remove };
  });
  const server = { ...guild, channels: { fetch: async (id: string) => id === channel.id ? channel : log } };
  const client = { ...interaction.client, user: { id: "bot", tag: "Relay" }, guilds: { cache: new Map([["g", server]]) } };
  await runTicketSla(client as never, store);
  expect(remove).toHaveBeenCalledOnce();
  expect(readdirSync(join(store.dataDir, "transcripts"))).toEqual([]);
  expect(store.tickets.get(channel.id)?.status).toBe("open");
  expect(dm).not.toHaveBeenCalled();
  expect(channel.delete).not.toHaveBeenCalled();
});

it("still deletes an archived channel when the final notice cannot be sent", async () => {
  const { store, run, channel } = fixture();
  await run("button", "ticket:open:1");
  channel.send.mockRejectedValueOnce(new Error("No send permission"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  await run("slash", "");
  expect(store.tickets.get(channel.id)?.status).toBe("closed");
  expect(channel.delete).toHaveBeenCalledOnce();
});

it("retries a failed channel deletion after restart without re-archiving or targeting older tickets", async () => {
  const { db, guild, store, run, channel, log } = fixture(undefined, true);
  store.tickets.create("g", "legacy", "old");
  store.tickets.close("legacy");
  await run("button", "ticket:open:1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  channel.delete.mockRejectedValueOnce(new Error("Discord unavailable"));
  await run("slash", "");
  const archived = store.tickets.get(channel.id)!;
  expect(archived.status).toBe("closed");
  expect(archived.channel_delete_at).toBeGreaterThan(archived.closed_at!);
  db.close();
  const reopened = openDatabase(store.dataDir);
  onTestFinished(() => { reopened.close(); });
  const restarted = createTicketStore(reopened, { dataDir: store.dataDir });
  expect(restarted.tickets.get(channel.id)).toEqual(archived);
  const fetch = vi.fn(async (_id: string) => channel);
  const client = { guilds: { cache: new Map([["g", { ...guild, channels: { fetch } }]]) } };
  reopened.prepare("UPDATE tickets SET channel_delete_at=unixepoch()-1 WHERE id=?").run(archived.id);
  await runTicketSla(client as never, restarted);
  await runTicketSla(client as never, restarted);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe(channel.id);
  expect(channel.delete).toHaveBeenCalledTimes(2);
  expect(log.send).toHaveBeenCalledOnce();
  expect(restarted.tickets.get(channel.id)).toEqual({ ...archived, channel_delete_at: null, channel_deleted: 1 });
});

it("resets the dropdown after each selection, including dismissed forms and duplicate attempts", async () => {
  const { store, type, run, interaction, guild } = fixture();
  const { edit, components } = interaction.message;
  store.ticketTypes.update({ ...type, form_questions: [{ label: "Details" }] });
  await run("select", "ticket:select");
  expect(edit).toHaveBeenCalledWith({ components });
  await run("select", "ticket:select");
  expect(interaction.showModal).toHaveBeenCalledTimes(2);
  expect(edit).toHaveBeenCalledTimes(2);

  store.ticketTypes.update(type);
  await run("select", "ticket:select");
  expect(edit).toHaveBeenCalledTimes(3);
  await run("select", "ticket:select");
  expect(edit).toHaveBeenCalledTimes(4);
  expect(guild.channels.create).toHaveBeenCalledTimes(1);
});

it("shows intake before deferral, routes overrides, stores answers and blocks duplicates", async () => {
  const { store, type, run, interaction, guild, channel } = fixture();
  store.ticketTypes.update({ ...type, staff_role_id: "team", category_id: "override", welcome_message: "Hello",
    form_questions: [{ label: "Details" }] });
  await run("select", "ticket:select");
  await run("button", "ticket:open:1");
  expect(interaction.showModal).toHaveBeenCalledTimes(2);
  expect(interaction.deferReply).not.toHaveBeenCalled();
  await run("modal", "ticket:modal:1", { "answer:0": " " });
  expect(guild.channels.create).not.toHaveBeenCalled();
  await run("modal", "ticket:modal:1", { "answer:0": "Help" });
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(guild.channels.create).toHaveBeenCalledWith(expect.objectContaining({
    parent: "override", name: "ticket-general-support-alex-123456",
    permissionOverwrites: expect.arrayContaining([expect.objectContaining({ id: "team" })]),
  }));
  // Discord only accepts this overwrite from administrators.
  expect(JSON.stringify(vi.mocked(guild.channels.create).mock.calls)).not.toContain("ManageRoles");
  expect(channel.send.mock.calls[0][0].embeds[0].toJSON()).toMatchObject({
    description: expect.stringContaining("Hello"), fields: [{ name: "Details", value: "Help" }],
  });
  expect(store.tickets.get(channel.id)).toMatchObject({ ticket_type_id: type.id,
    form_answers_json: JSON.stringify([{ label: "Details", answer: "Help" }]) });
  await run("modal", "ticket:modal:1", { "answer:0": "Again" });
  expect(guild.channels.create).toHaveBeenCalledTimes(1);
});

it.each(["https://relay.example", undefined])("archives and delivers correctly with PUBLIC_URL %s", async publicUrl => {
  const { store, run, interaction, type, log, channel, dm } = fixture(publicUrl);
  await run("button", "ticket:open:1");
  await run("button", "ticket:close");
  expect(interaction.showModal.mock.calls[0][0].toJSON().custom_id).toBe("ticket:close_modal:1");
  store.ticketTypes.update({ ...type, allow_opener_close: 0 });
  await run("modal", "ticket:close_modal:1", { reason: "Denied" });
  await run("slash", "", { reason: "Denied" });
  expect(log.send).not.toHaveBeenCalled();
  interaction.member.roles.cache.add("staff");
  await run("modal", "ticket:close_modal:1", { reason: "Resolved" });
  const ticket = store.tickets.get(channel.id)!;
  expect(ticket).toMatchObject({ closed_by: "u", close_reason: "Resolved", closed_at: expect.any(Number), status: "closed" });
  const html = readFileSync(join(store.dataDir, "transcripts", ticket.transcript_token + ".html"), "utf8");
  expect(html).toContain("Resolved");
  const payload = log.send.mock.calls[0][0];
  expect(payload.embeds[0].toJSON().title).toBe("Ticket #1 closed");
  expect(payload.content).toBeUndefined();
  if (publicUrl) {
    expect(payload.files).toBeUndefined();
    expect(payload.components[0].toJSON().components[0]).toMatchObject({
      label: "View Transcript", style: ButtonStyle.Link, url: publicUrl + "/t/" + ticket.transcript_token,
    });
  } else {
    expect(payload.files[0].attachment.toString()).toBe(html);
    expect(payload.components).toBeUndefined();
  }
  expect(dm).toHaveBeenCalledWith("u", payload);
  expect(channel.delete).toHaveBeenCalledOnce();
});

it("fits five maximum answers and a claim footer into Discord's 6000-character embed budget", async () => {
  const { store, type, run, interaction, channel } = fixture();
  const long = "x".repeat(4096);
  store.ticketTypes.update({ ...type, name: long, welcome_message: long,
    form_questions: Array.from({ length: 5 }, () => ({ label: long, placeholder: long })) });
  await run("button", "ticket:open:1");
  const modal = interaction.showModal.mock.calls[0][0].toJSON();
  expect(modal.title).toHaveLength(45);
  const responses: Record<string, string> = {};
  for (const { label, component } of modal.components) {
    expect(label).toHaveLength(45);
    expect(component.placeholder).toHaveLength(100);
    responses[component.custom_id] = "a".repeat(component.max_length);
  }
  await run("modal", modal.custom_id, responses);
  const embed = channel.send.mock.calls[0][0].embeds[0];
  expect(embed.toJSON().fields).toHaveLength(5);
  expect(embed.length + 64).toBeLessThanOrEqual(6000);
  expect(channel.send.mock.calls[1][0].embeds[0].toJSON().description).toBe(long);
});

it("keeps a longer welcome in the controls message when it fits", async () => {
  const { store, type, run, channel } = fixture();
  const welcome = "Please read this first. ".repeat(80) + "Thanks.";
  store.ticketTypes.update({ ...type, welcome_message: welcome });
  await run("button", "ticket:open:1");
  expect(channel.send).toHaveBeenCalledOnce();
  expect(channel.send.mock.calls[0][0].embeds[0].toJSON().description).toContain(welcome);
});

it("serializes Discord claims and keeps the transferred owner after reopening SQLite", async () => {
  const { store, interaction, guild, run, db } = fixture(undefined, true);
  store.tickets.create("g", "ticket", "opener");
  interaction.member.roles.cache.add("staff");
  Object.assign(guild, { members: { fetch: async () => ({
    ...interaction.member, id: "u", user: interaction.user, permissions: interaction.memberPermissions,
  }) } });
  Object.assign(interaction.message, { embeds: [{ title: "#1 · Support" }] });
  await Promise.all([run("button", "ticket:claim"), run("button", "ticket:claim")]);
  expect(interaction.message.edit).toHaveBeenCalledOnce();
  expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining("already in progress"));
  const claimed = store.tickets.get("ticket")!;
  expect(claimed).toMatchObject({ claimed_by: "u", owner_sync_pending: 0 });
  store.tickets.changeOwner(claimed, interaction.user, "other", "handover");
  db.close();
  const reopened = openDatabase(store.dataDir);
  try {
    expect(createTicketStore(reopened).tickets.get("ticket")).toMatchObject({
      claimed_by: "other", owner_version: 2, owner_sync_pending: 1,
    });
  } finally { reopened.close(); }
});

it("snapshots the configured SLA on creation, including disabled targets", () => {
  const { store } = fixture();
  const settings = store.settings.get("g")!;
  store.settings.upsert({ ...settings, sla_alert_minutes: 10 });
  store.open("g", "first", "u", 1, []);
  store.settings.upsert({ ...settings, sla_alert_minutes: 0 });
  expect(store.tickets.get("first")?.sla_target_minutes).toBe(10);
  expect(store.open("g", "next", "u", 1, []).sla_target_minutes).toBe(0);
});

it("finishes closure and leaves pending work when indexing fails", async () => {
  const { store, run, channel, db } = fixture();
  await run("button", "ticket:open:1");
  vi.spyOn(store, "indexTranscript").mockImplementation(() => { throw new Error("index unavailable"); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  await run("slash", "");
  expect(store.tickets.get(channel.id)?.status).toBe("closed");
  expect(channel.delete).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT state FROM transcript_index").pluck().get()).toBe("pending");
});
