import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ChannelType, Collection, type Client } from "discord.js";
import { generateSignedCookie } from "hono/cookie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { createTicketStore } from "../src/interactions/tickets.js";
import { inboxBus, messageItem, publish, stopInboxStreams } from "../src/services/inboxBus.js";
import { dashboardAccess } from "../src/web/access.js";
import { createApp } from "../src/web/server.js";
import { handleComposerKey, mergeItems, renderItem } from "../src/web/public/inbox.js";

async function setup() {
  const dataDir = mkdtempSync(join(process.cwd(), ".inbox-test-"));
  const db = openDatabase(":memory:");
  const store = createTicketStore(db);
  const ticket = store.tickets.create("1", "10", "77");
  store.tickets.create("2", "11", "88");
  const messages = new Collection();
  const send = vi.fn(async ({ content }: { content: string }) => ({
    id: "100", content, author: { id: "99", bot: true }, createdTimestamp: Date.now(),
  }));
  const channel = { id: "10", type: ChannelType.GuildText, name: "help", send,
    delete: vi.fn(), permissionsFor: () => ({ has: () => true }),
    messages: { fetch: vi.fn(async () => messages) } };
  const client = { guilds: { cache: new Map() }, users: { cache: new Map() }, user: { id: "99" } };
  const log = { id: "20", type: ChannelType.GuildText, send: vi.fn(), permissionsFor: () => ({ has: () => false }) };
  const member = { id: "42", permissions: { has: () => true } };
  const guild = { client, roles: { everyone: {} }, id: "1", members: { cache: new Map(), fetch: vi.fn(async () => member) },
    channels: { fetch: async () => log, cache: new Map([["10", channel]]) } };
  client.guilds.cache.set("1", guild).set("2", { ...guild, id: "2", members: { fetch: async () => null } });
  store.webSessions.upsert({ token: "session", user_id: "42", username: "Alex", avatar: null,
    guilds: [{ id: "1", name: "Server", icon: null, permissions: "32" }],
    expires_at: Math.floor(Date.now() / 1000) + 3600 });
  const app = createApp(client as unknown as Client, db, { clientId: "123", sessionSecret: "secret", dataDir, publicUrl: "https://relay.example" });
  const cookie = (await generateSignedCookie("relay_session", "session", "secret")).split(";")[0];
  const base = "/api/guilds/1/tickets/";
  const request = (path: string, data?: object, method = data ? "POST" : "GET") => app.request(base + path, {
    headers: { cookie, "Content-Type": "application/json" },
    method, body: JSON.stringify(data),
  });
  return { dataDir, log, db, app, store, ticket, request, send, messages, channel, cookie, base, member, guild };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => { ctx = await setup(); });
afterEach(() => {
  stopInboxStreams();
  ctx.db.close();
  rmSync(ctx.dataDir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("requires a session, guild admin rights and a ticket belonging to that guild", async () => {
  const { app, base, cookie, request } = ctx;
  expect((await app.request(base + "open")).status).toBe(401);
  expect((await app.request("/api/guilds/2/tickets/1/stream", { headers: { cookie } })).status).toBe(403);
  expect((await request("2/notes", { content: "private" })).status).toBe(404);
  await expect((await request("open")).json()).resolves.toMatchObject([{ id: 1, openerUsername: "Unknown user", waiting: true }]);
});

it("grants no dashboard access by default to ticket staff with a stale manager session", async () => {
  const { store, member, request, app, cookie, send } = ctx;
  store.settings.upsert({ guild_id: "1", staff_role_id: "support", ticket_category_id: null, ticket_log_channel_id: null });
  member.permissions.has = () => false;
  Object.assign(member, { roles: { cache: new Map([["support", {}]]) } });
  const headers = { cookie };
  expect(await (await app.request("/api/me", { headers })).json()).toMatchObject({ guilds: [] });
  for (const path of ["open?counts=only", "1/messages", "1/stream", "closed?phrase=private", "closed/1/history"]) {
    expect((await request(path)).status).toBe(403);
  }
  for (const path of ["analytics", "transcripts", "settings"]) {
    expect((await app.request("/api/guilds/1/" + path, { headers })).status).toBe(403);
  }
  expect((await request("1/reply", { content: "restricted" })).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it("cancels a write when the session is revoked during the Discord access check", async () => {
  const { guild, member, store, request, send } = ctx;
  guild.members.fetch.mockImplementationOnce(async () => {
    store.webSessions.remove("session");
    return member;
  });
  expect((await request("1/reply", { content: "already logged out" })).status).toBe(401);
  expect(send).not.toHaveBeenCalled();
});

it("persists private notes, merges chronological history and cleans up SSE", async () => {
  const { request, send, store, ticket, messages } = ctx;
  const stream = await request("1/stream");
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  const reader = stream.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await read()).toContain(": connected");
  const message = { id: "9", author: { id: "77", tag: "opener" }, createdTimestamp: 100,
    content: "Help", attachments: new Map([["1", { name: "test", url: "https://example.org" }]]) };
  Object.assign(ctx.channel, { lastMessage: message });
  messages.set("9", message);
  publish(ticket, messageItem(message as never, "77"));
  expect(await read()).toContain("event: message");
  expect((await request("1/notes", { content: "secret" })).status).toBe(200);
  expect(await read()).toContain("event: note");
  expect(send).not.toHaveBeenCalled();
  expect(store.ticketNotes.list("1", 1)[0].content).toBe("secret");
  expect(store.ticketNotes.list("1", 1)[0].created_at).toMatch(/\.\d{3}$/);
  expect(store.tickets.get("10")?.first_response_at).toBeNull();
  expect(await (await request("1/messages")).json()).toMatchObject([
    { kind: "message", author: "opener", attachments: [{ name: "test" }] },
    { kind: "note", content: "secret", author: "Alex" },
  ]);
  await reader.cancel();
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it("rejects invalid replies and records attributed staff activity without pinging users", async () => {
  const { request, send, store } = ctx;
  for (const content of [" ", "x".repeat(1901)]) expect((await request("1/reply", { content })).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  expect((await request("1/reply", { content: "hello" })).status).toBe(200);
  expect(send).toHaveBeenCalledWith({ content: "**@Alex** (Staff)\nhello", allowedMentions: { parse: [], repliedUser: true } });
  const first = store.tickets.get("10")!;
  expect(first.first_response_at).toBeTruthy();
  expect(first.first_responder_id).toBe("42");
  expect(first.last_staff_message_at).toBe(first.first_response_at);
  await request("1/reply", { content: "again" });
  expect(store.tickets.get("10")?.first_response_at).toBe(first.first_response_at);
});

it("rejects implicit takeover and stale unassignment", async () => {
  const { request, store } = ctx;
  const listener = vi.fn();
  store.tickets.claim("10", "previous");
  expect((await request("1/claim", {})).status).toBe(409);
  expect((await request("1/unclaim", { ownerVersion: 0 })).status).toBe(409);
  expect((await request("1/unclaim", { ownerVersion: 1 })).status).toBe(200);
  inboxBus.once("1:1", listener);
  expect((await request("1/claim", { ownerVersion: 2 })).status).toBe(200);
  expect(listener).toHaveBeenCalledWith({ kind: "status", status: "open", claimed_by: "42" });
  expect(store.tickets.claim("10", "other")).toBe(false);
  inboxBus.once("1:1", listener);
  expect((await request("1/unclaim", { ownerVersion: 3 })).status).toBe(200);
  expect(store.tickets.get("10")?.claimed_by).toBeNull();
  expect(listener).toHaveBeenLastCalledWith({ kind: "status", status: "open", claimed_by: null });
  expect((await request("1/close", { reason: "done" })).status).toBe(400);
});

it("reports a saved claim even if the original Discord controls cannot be updated", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    ctx.channel.messages.fetch.mockRejectedValueOnce(new Error("History unavailable"));
    expect((await ctx.request("1/claim", {})).status).toBe(200);
    expect(ctx.store.tickets.get("10")?.claimed_by).toBe("42");
  } finally {
    warn.mockRestore();
  }
});

it("sends heartbeats until the session expires or is revoked", async () => {
  vi.useFakeTimers();
  const reader = (await ctx.request("1/stream")).body!.getReader();
  await reader.read();
  vi.advanceTimersByTime(25000);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(": ping");
  ctx.store.webSessions.remove("session");
  vi.advanceTimersByTime(25000);
  expect((await reader.read()).done).toBe(true);
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it.each(["logout", "demotion", "bot removed"])("ends live updates before sending private events after %s", async reason => {
  const reader = (await ctx.request("1/stream")).body!.getReader();
  await reader.read();
  if (reason === "logout") ctx.store.webSessions.remove("session");
  if (reason === "demotion") ctx.member.permissions.has = () => false;
  if (reason === "bot removed") ctx.guild.client.guilds.cache.delete("1");
  publish(ctx.ticket, { kind: "note", id: 2, timestamp: Date.now(), author: "Staff", content: "confidential" });
  expect((await reader.read()).done).toBe(true);
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it("delivers a burst of live events in order after one shared permission check", async () => {
  const reader = (await ctx.request("1/stream")).body!.getReader();
  await reader.read();
  ctx.guild.members.fetch.mockClear();
  for (const id of [3, 4]) publish(ctx.ticket, {
    kind: "note", id, timestamp: Date.now(), author: "Staff", content: "note " + id,
  });
  for (const id of [3, 4]) expect(new TextDecoder().decode((await reader.read()).value)).toContain("note " + id);
  expect(ctx.guild.members.fetch).toHaveBeenCalledOnce();
  await reader.cancel();
});

it("does not leave an event subscription behind on HEAD requests", async () => {
  const response = await ctx.app.request(ctx.base + "1/stream", { method: "HEAD", headers: { cookie: ctx.cookie } });
  expect(response.status).toBe(200);
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it("prevents a stream from opening if shutdown starts during the access check", async () => {
  const shutdown = new AbortController();
  const { guild, db, cookie, base, dataDir, member } = ctx;
  const app = createApp(guild.client as unknown as Client, db,
    { clientId: "123", sessionSecret: "secret", dataDir }, shutdown.signal);
  guild.members.fetch.mockImplementationOnce(async () => {
    shutdown.abort();
    return member;
  });
  const response = await app.request(base + "1/stream", { headers: { cookie } });
  expect(response.status).toBe(503);
  expect(inboxBus.listenerCount("1:1")).toBe(0);
});

it("archives through the shared close pipeline without leaking internal notes", async () => {
  const { store, request, channel, app, log } = ctx;
  store.settings.upsert({ guild_id: "1", ticket_category_id: null, staff_role_id: null, ticket_log_channel_id: "20" });
  await request("1/notes", { content: "confidential-note" });
  const reader = (await request("1/stream")).body!.getReader();
  await reader.read();
  const closing = request("1/close", { reason: "Resolved" });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('"status":"closed"');
  expect((await reader.read()).done).toBe(true);
  const closed = store.tickets.get("10")!;
  expect(closed).toMatchObject({ status: "closed", closed_by: "42", close_reason: "Resolved" });
  expect(log.send).toHaveBeenCalledOnce();
  const transcript = await app.request("/t/" + closed.transcript_token);
  expect(transcript.status).toBe(200);
  expect(await (await request("closed?search=%23001")).json()).toMatchObject({ tickets: [{ url: "/t/" + closed.transcript_token }] });
  expect(await transcript.text()).not.toContain("confidential-note");
  expect(await (await request("closed?phrase=confidential-note")).json()).toMatchObject({
    tickets: [], coverage: { indexed: 1 },
  });
  expect((await closing).status).toBe(200);
  expect(channel.delete).toHaveBeenCalledOnce();
  expect((await request("1/reply", { content: "late" })).status).toBe(404);
}, 10000);

it("renders untrusted names, attachments and notes as literal text and excludes script URLs", () => {
  class Element {
    children: Element[] = [];
    textContent = "";
    set innerHTML(_: string) { throw new Error("unsafe HTML"); }
    append(...children: Element[]) { this.children.push(...children); }
  }
  vi.stubGlobal("document", { createElement: () => new Element() });
  const attack = '<img src=x onerror="alert(1)">';
  const item = { author: attack, content: attack, timestamp: 0 };
  const note = renderItem({ ...item, kind: "note" });
  expect(note.children[0].textContent).toBe(attack);
  expect(note.children[2].textContent).toBe(attack);
  const message = renderItem({ ...item, kind: "message", attachments: [
    { name: attack, url: "https://example.org" }, { name: attack, url: "javascript:alert(1)" },
  ] });
  expect(message.children).toHaveLength(4);
  expect(message.children[3].textContent).toBe(attack);
});

it("merges reconnect history with live events without duplicating web replies", () => {
  const items = new Map();
  const reply = { kind: "message", id: "1", timestamp: 2 };
  const note = { kind: "note", id: 1, timestamp: 3 };
  const earlier = { kind: "message", id: "2", timestamp: 1 };
  mergeItems(items, [reply, note]);
  expect(mergeItems(items, [earlier, { ...reply }, note])).toEqual([earlier, reply, note]);
});

it("submits once on Enter and leaves Shift+Enter and IME input to the browser", () => {
  const form = { requestSubmit: vi.fn() };
  const event = { key: "Enter", currentTarget: { form, readOnly: false }, preventDefault: vi.fn() };
  handleComposerKey({ ...event, shiftKey: true });
  handleComposerKey({ ...event, isComposing: true });
  handleComposerKey({ ...event, key: "a" });
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(form.requestSubmit).not.toHaveBeenCalled();

  handleComposerKey(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(form.requestSubmit).toHaveBeenCalledOnce();
  handleComposerKey({ ...event, repeat: true });
  event.currentTarget.readOnly = true;
  handleComposerKey(event);
  expect(form.requestSubmit).toHaveBeenCalledOnce();
  event.currentTarget.readOnly = false;
  handleComposerKey(event);
  expect(form.requestSubmit).toHaveBeenCalledTimes(2);
});

it("validates a native reply target and serializes the staff body", async () => {
  const { request, send } = ctx;
  for (const replyToMessageId of [null, 123, "123", "x".repeat(18), "1".repeat(21)]) {
    expect((await request("1/reply", { content: "ok", replyToMessageId })).status).toBe(400);
  }
  expect(send).not.toHaveBeenCalled();
  const replyToMessageId = "123456789012345678";
  const result = await request("1/reply", { content: " ok ", replyToMessageId });
  expect(send).toHaveBeenCalledWith({
    content: "**@Alex** (Staff)\nok", allowedMentions: { parse: [], repliedUser: true },
    reply: { messageReference: replyToMessageId, failIfNotExists: false },
  });
  expect(await result.json()).toMatchObject({ authorName: "Alex", isStaffReply: true,
    canEdit: true, content: "ok", editableBody: "ok" });
});

it("protects other authors and retains the original staff attribution on edits", async () => {
  const { request, channel } = ctx;
  const edit = vi.fn(async ({ content }) => ({
    id: "15", author: { id: "99", bot: true }, content, createdTimestamp: 100, editedTimestamp: 200,
  }));
  const patch = () => request("1/messages/15", { content: " fixed " }, "PATCH");
  channel.messages.fetch.mockRejectedValueOnce(new Error("missing"));
  expect((await patch()).status).toBe(404);
  channel.messages.fetch.mockResolvedValueOnce({ author: { id: "77" }, edit } as never);
  expect((await patch()).status).toBe(403);
  expect(edit).not.toHaveBeenCalled();
  channel.messages.fetch.mockResolvedValueOnce({ author: { id: "99" }, content: "**@Sam** (Staff)\nold", edit } as never);
  const listener = vi.fn();
  inboxBus.once("1:1", listener);
  expect(await (await patch()).json()).toMatchObject({ authorName: "Sam", content: "fixed",
    editableBody: "fixed", canEdit: true, editedAt: new Date(200).toISOString() });
  expect(edit).toHaveBeenCalledWith({ content: "**@Sam** (Staff)\nfixed", allowedMentions: { parse: [] } });
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ kind: "message_update", id: "15" }));
});

it("persists scoped note edits and streams their updated timestamp", async () => {
  const { request, store } = ctx;
  await request("1/notes", { content: "old" });
  expect(store.ticketNotes.updateTicketNote(1, "2", 1, "wrong")).toBeUndefined();
  const reader = (await request("1/stream")).body!.getReader();
  await reader.read();
  const result = await request("1/notes/1", { content: " new " }, "PATCH");
  const row = store.ticketNotes.list("1", 1)[0];
  expect(row.updated_at).toBeTruthy();
  expect(row.content).toBe("new");
  expect(await result.json()).toMatchObject({ kind: "note", editedAt: row.updated_at, canEdit: true });
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: note_update");
  await reader.cancel();
});

it("resolves ticket identities, references, mentions and media", async () => {
  const { guild, store, messages, request } = ctx;
  guild.members.cache.set("77", { user: { username: "Pat", displayAvatarURL: () => "avatar" } });
  Object.assign(guild.client.users, { fetch: async () => ({ username: "Sam" }) });
  store.tickets.claim("10", "55");
  const message = { id: "9", author: { id: "77", username: "Pat" }, createdTimestamp: 100,
    content: "<@77> <#10>", attachments: new Map([["1", { name: "test.png", url: "url", contentType: "image/png" }]]),
    embeds: [{ title: "title", image: { url: "image" } }], stickers: new Map([["2", { name: "wave" }]]) };
  Object.assign(ctx.channel, { lastMessage: message });
  messages.set("9", message);
  messages.set("10", { ...message, id: "10", createdTimestamp: 200, reference: { messageId: "9" } });
  expect(await (await request("open")).json()).toMatchObject([{ openerUsername: "Pat", openerAvatar: "avatar",
    claimedByUsername: "Sam", channelId: "10", lastMessagePreview: "@Pat #help", formAnswers: [] }]);
  expect(await (await request("1/messages")).json()).toMatchObject([
    { canEdit: false, attachments: [{ isImage: true, contentType: "image/png" }],
      embeds: [{ title: "title", imageUrl: "image" }], stickers: [{ name: "wave" }] },
    { replyTo: { id: "9", authorName: "Pat", preview: "@Pat #help" } },
    { kind: "event", authorName: "Sam", content: "Owner changed from Unassigned to Sam" },
  ]);
});

it("orders SQLite queues without fetching missing previews and follows web and Discord replies", async () => {
  const { db, channel, request, store } = ctx;
  db.prepare("INSERT INTO guild_settings (guild_id, sla_alert_minutes) VALUES (?, ?)").run("1", 10);
  store.tickets.create("1", "12", "88");
  db.prepare("UPDATE tickets SET created_at=created_at-? WHERE channel_id=?").run(1200, "12");
  const rows = async () => (await request("open")).json();
  expect(await rows()).toMatchObject([
    { channelId: "12", waiting: true, overdue: true, lastMessagePreview: "" },
    { channelId: "10", waiting: true, overdue: false, lastMessagePreview: "" },
  ]);
  expect(channel.messages.fetch).not.toHaveBeenCalled();
  expect(await (await request("open?counts=only")).json()).toEqual({
    counts: { all: 2, staff: 2, customer: 0, overdue: 1, unassigned: 2, mine: 0 },
  });
  db.prepare("UPDATE guild_settings SET sla_alert_minutes=? WHERE guild_id=?").run(0, "1");
  await request("1/notes", { content: "private" });
  store.tickets.claim("10", "42");
  expect(await rows()).toMatchObject([{ overdue: false }, { waiting: true, claimed_by: "42" }]);
  expect((await request("1/reply", { content: "hello" })).ok).toBe(true);
  expect(await (await request("open?counts=include")).json()).toMatchObject({
    counts: { all: 2, staff: 1, customer: 1, overdue: 0, unassigned: 1, mine: 1 },
    tickets: [{ waiting: true }, { waiting: false }],
  });
  store.tickets.recordMessage("1", "10", "77", new Date(Date.now() + 1000).toISOString());
  expect(await rows()).toMatchObject([{ waiting: true }, { waiting: true, overdue: false }]);
});

it("transfers Mine, keeps the handover private and retries only the Discord display", async () => {
  const { request, store, db, guild, messages, send } = ctx;
  const ownerId = "123456789012345678";
  const mine = async () => (await (await request("open?counts=only")).json()).counts.mine;
  store.tickets.claim("10", "42");
  expect(await mine()).toBe(1);
  guild.members.fetch.mockResolvedValueOnce(ctx.member).mockResolvedValueOnce({ ...ctx.member, id: ownerId });
  const data = { ownerVersion: 1, ownerId, summary: "Private follow-up" };
  expect(await (await request("1/transfer", data)).json()).toEqual({ ok: true, synced: false });
  expect(await mine()).toBe(0);
  expect((await request("1/transfer", data)).status).toBe(409);
  store.webSessions.upsert({ ...store.webSessions.get("session")!, user_id: ownerId });
  guild.members.fetch.mockResolvedValue({ ...ctx.member, id: ownerId });
  expect(await mine()).toBe(1);
  const edit = vi.fn();
  messages.set("1", { author: { id: "99" }, embeds: [{ title: "#1 · Support" }], edit });
  expect(await (await request("1/sync-owner", { ownerVersion: 2 })).json()).toEqual({ ok: true, synced: true });
  expect(edit.mock.calls[0][0].embeds[0].toJSON().footer.text).toContain(ownerId);
  expect(JSON.stringify(edit.mock.calls)).not.toContain(data.summary);
  expect(send).not.toHaveBeenCalled();
  expect(store.ticketNotes.list("1", 1)).toMatchObject([{ content: data.summary }]);
  expect(db.prepare("SELECT count(*) FROM ticket_ownership_events").pluck().get()).toBe(2);
  expect(store.tickets.get("10")).toMatchObject({ owner_sync_pending: 0, first_response_at: null });
  await request("1/unclaim", { ownerVersion: 2 });
  expect(edit.mock.calls[1][0].embeds[0].toJSON().footer).toBeUndefined();
});

it("requires a current guild member with the ticket staff override and channel access", async () => {
  const { request, guild, channel, db, store } = ctx;
  const ownerId = "123456789012345678";
  const target = { id: ownerId, permissions: { has: () => false }, roles: { cache: new Set(["default"]) } };
  store.settings.upsert({ guild_id: "1", staff_role_id: "default", ticket_category_id: "category", ticket_log_channel_id: "20" });
  db.prepare("UPDATE ticket_types SET staff_role_id=? WHERE guild_id=?").run("override", "1");
  db.prepare("UPDATE tickets SET ticket_type_id=? WHERE guild_id=?").run(store.ticketTypes.list("1")[0].id, "1");
  const assign = async () => (await request("1/assign", { ownerId, ownerVersion: 0 })).status;
  expect(await assign()).toBe(400);
  guild.members.fetch.mockImplementation(async ({ user }) => user === ownerId ? target : ctx.member);
  expect(await assign()).toBe(400);
  target.roles.cache.add("override");
  channel.permissionsFor = () => ({ has: () => false });
  expect(await assign()).toBe(400);
  channel.permissionsFor = () => ({ has: () => true });
  expect(await assign()).toBe(200);
  expect(store.tickets.get("10")?.claimed_by).toBe(ownerId);
});

it("allows only one winner when two assignments race for an unowned ticket", async () => {
  const { request, guild, db } = ctx;
  guild.members.fetch.mockImplementation(async ({ user }) => ({ ...ctx.member, id: user }));
  const results = await Promise.all(["123456789012345678", "123456789012345679"].map(ownerId =>
    request("1/assign", { ownerId, ownerVersion: 0, summary: "handover" })));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(db.prepare("SELECT count(*) FROM ticket_ownership_events").pluck().get()).toBe(1);
  expect(ctx.store.ticketNotes.list("1", 1)).toHaveLength(1);
});

it("reuses normalized guild tags, records actual changes and preserves the SLA clock", async () => {
  const { request, store, send, db } = ctx;
  const before = store.tickets.get("10")!;
  const change = (data: object) => request("1/metadata", data);
  expect((await change({ priority: "Immediate" })).status).toBe(400);
  expect((await change({ tag: "x".repeat(33) })).status).toBe(400);
  expect((await request("2/metadata", { tag: "foreign" })).status).toBe(404);
  for (const tag of [" Billing  Issue ", "ＢILLING issue", "VIP"]) expect((await change({ tag })).status).toBe(200);
  await change({ priority: "Urgent" });
  await change({ priority: "Urgent" });
  expect(store.tickets.get("10")).toEqual({ ...before, priority: "Urgent" });
  expect(await (await request("open?counts=include")).json()).toMatchObject({
    tags: ["Billing Issue", "VIP"], tickets: [{ priority: "Urgent", tags: ["Billing Issue", "VIP"], waiting: true }],
  });
  await change({ tag: "vip", remove: true });
  expect(await (await request("open?counts=include")).json()).toMatchObject({
    tags: ["Billing Issue", "VIP"], tickets: [{ tags: ["Billing Issue"] }],
  });
  expect(await (await request("1/messages")).json()).toHaveLength(4);
  expect(db.prepare("SELECT count(*) FROM ticket_metadata_events WHERE guild_id='2'").pluck().get()).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("validates mention recipients and persists read state for only the signed-in recipient", async () => {
  const { guild, request, store, member, send, db } = ctx;
  const id = "123456789012345678";
  const data = { content: "private handover", mentions: [id, id] };
  guild.members.fetch.mockImplementation(async ({ user }) => user === id ?
    { id, permissions: { has: () => false } } : member);
  expect((await request("1/notes", data)).status).toBe(400);
  expect(store.ticketNotes.list("1", 1)).toEqual([]);
  guild.members.fetch.mockImplementation(async ({ user }) => ({ ...member, id: user }));
  expect(await (await request("1/assign", { ownerVersion: 0, ownerId: id, summary: data.content,
    mentions: data.mentions })).json()).toMatchObject({ ok: true });
  expect(await (await request("1/notes", data)).json()).toMatchObject({ mentions: [id] });
  const unread = async () => (await (await request("open")).json())[0].unreadMentions;
  expect(await unread()).toEqual([]);
  await request("1/read", { noteId: 1 });
  store.webSessions.upsert({ ...store.webSessions.get("session")!, user_id: id });
  expect(await unread()).toEqual([1, 2]);
  await request("1/read", { noteId: 1 });
  expect(await unread()).toEqual([2]);
  expect(db.prepare("SELECT read_at FROM ticket_mentions WHERE note_id=1").pluck().get()).toBeTruthy();
  expect(await (await request("1/messages")).json()).toContainEqual(
    expect.objectContaining({ kind: "note", content: data.content, mentions: [id] }));
  expect(send).not.toHaveBeenCalled();
});

it("separates same-opener histories by guild and loads handovers only on demand", async () => {
  const { db, request, store, app, base } = ctx;
  const previous = store.tickets.create("1", "12", "77");
  db.exec("UPDATE tickets SET opener_id='77',status='closed' WHERE id IN (2,3)");
  store.ticketNotes.add({ guild_id: "1", ticket_id: previous.id, author_id: "42", author_name: "Alex",
    content: "private handover" }, [], true);
  db.exec("INSERT INTO ticket_ownership_events(guild_id,ticket_id,version,actor_id,new_owner) VALUES ('1',3,1,'42','43')");
  ctx.guild.members.cache.set("77", { user: { username: "Pat" } });
  const result = await (await request("closed?opener=77")).json();
  expect(result).toMatchObject({ tickets: [{ id: 3, opener_name: "Pat" }] });
  expect(JSON.stringify(result)).not.toContain("private handover");
  expect((await app.request(base + "closed/3/history")).status).toBe(401);
  for (const id of [1, 2]) expect((await request("closed/" + id + "/history")).status).toBe(404);
  const history = await (await request("closed/3/history")).text();
  expect(history).toContain("private handover");
  expect(history).toContain("Owner changed from Unassigned to 43");
});

it("matches live queues and keeps first replies separate from transferred ownership and closures", async ({ onTestFinished }) => {
  const { db, store, request, app, cookie } = ctx;
  const now = Math.floor(Date.now() / 1000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  onTestFinished(() => { clock.mockRestore(); });
  const stats = async (days: number) => (await app.request("/api/guilds/1/analytics?days=" + days, {
    headers: { cookie },
  })).json();
  store.settings.upsert({ guild_id: "1", ticket_category_id: null, ticket_log_channel_id: null,
    staff_role_id: null, sla_alert_minutes: 5 });
  const since = now - 7 * 86400;
  db.prepare("UPDATE tickets SET created_at=?, sla_target_minutes=5 WHERE channel_id='10'").run(since);
  store.tickets.claim("10", "42");
  store.tickets.recordMessage("1", "10", "42", new Date((since + 320) * 1000).toISOString());
  store.tickets.changeOwner(store.tickets.get("10")!, { id: "42", tag: "Alex" }, "55");
  const insert = db.prepare(`INSERT INTO tickets
    (guild_id,channel_id,opener_id,status,created_at,closed_at,closed_by,sla_target_minutes)
    VALUES ('1',?,'77',?,?,?,?,?)`);
  insert.run("12", "open", now - 300, null, null, 5);
  insert.run("13", "closed", since - 600, since, "99", 10);
  insert.run("14", "closed", now - 120, now, "66", 0);
  insert.run("15", "closed", since - 800, since - 1, null, null);
  const { counts } = await (await request("open?counts=only")).json();
  expect(await stats(7)).toMatchObject({
    counts, openCount: 2, longestWaitMs: 300000, workload: [{ userId: "55", count: 1 }],
    openedInWindow: 3, closedInWindow: 2, responseSamples: 1, avgFirstResponseSeconds: 320,
    resolutionSamples: 2, avgResolutionSeconds: 360, slaSamples: 2, slaBreachCount: 2,
    closures: { automated: 1, staff: 1, opener: 0, unknown: 0 },
    staffLeaderboard: [
      { userId: "66", closedCount: 1, firstReplies: 0 },
      { userId: "42", claimedCount: 0, firstReplies: 1, avgResponseSeconds: 320 },
      { userId: "55", claimedCount: 1, firstReplies: 0, avgResponseSeconds: null },
    ],
  });
  expect(counts).toMatchObject({ overdue: 1, unassigned: 1 });
  for (const days of [30, 90]) expect(await stats(days)).toMatchObject({
    openedInWindow: 5, closedInWindow: 3, closures: { unknown: 1 }, unknownTargets: 1,
  });
  expect((await app.request("/api/guilds/1/analytics?days=8", { headers: { cookie } })).status).toBe(400);
});

it("validates the entire bulk request and requires explicit closure confirmation and a reason", async () => {
  const { request, store, log } = ctx;
  const item = { id: 1, ownerVersion: 0 };
  for (const items of [[], [item, item], [item, { id: 2 }],
    Array.from({ length: 11 }, (_, i) => ({ ...item, id: i + 1 }))]) {
    expect((await request("bulk", { action: "priority", priority: "High", items })).status).toBe(400);
  }
  for (const data of [{ reason: "done" }, { confirmed: true, reason: " " }, { confirmed: true }]) {
    expect((await request("bulk", { action: "close", items: [item], ...data })).status).toBe(400);
  }
  expect(store.tickets.get("10")).toMatchObject({ status: "open", priority: "Normal" });
  expect(log.send).not.toHaveBeenCalled();
});

it("checks guild, ownership and live permission per item, recording metadata only once", async () => {
  const { store, request, db, guild, member } = ctx;
  store.tickets.create("1", "12", "89");
  store.tickets.claim("12", "55");
  const items = [1, 2, 3].map(id => ({ id, ownerVersion: 0 }));
  const change = async (data: object) => (await request("bulk", { items, ...data })).json();
  for (const data of [{ action: "priority", priority: "Urgent" }, { action: "tag", tag: " Billing " },
    { action: "tag", tag: "billing" }]) {
    expect(await change(data)).toMatchObject({ results: [
      { id: 1, status: "success" }, { id: 2, status: "conflict" }, { id: 3, status: "conflict" },
    ] });
  }
  expect(db.prepare("SELECT count(*) FROM ticket_metadata_events").pluck().get()).toBe(2);
  guild.members.fetch.mockResolvedValueOnce(member).mockResolvedValueOnce({ ...member, permissions: { has: () => false } });
  expect(await change({ action: "priority", priority: "Low" })).toMatchObject({ results: [{ status: "failed" },
    { status: "conflict" }, { status: "conflict" }] });
  expect(store.tickets.get("10")?.priority).toBe("Urgent");
  expect(store.tickets.get("11")?.priority).toBe("Normal");
  expect(store.tickets.get("12")?.priority).toBe("Normal");
});

it("retries a failed Discord display update without creating another ownership event", async () => {
  const { request, guild, db, messages, store } = ctx;
  const ownerId = "123456789012345678";
  guild.members.fetch.mockImplementation(async ({ user }) => ({ ...ctx.member, id: user }));
  const assign = async (ownerVersion: number) => (await request("bulk", {
    action: "assign", ownerId, items: [{ id: 1, ownerVersion }],
  })).json();
  expect(await assign(0)).toMatchObject({ results: [{ status: "failed", ownerVersion: 1 }] });
  const edit = vi.fn();
  messages.set("1", { author: { id: "99" }, embeds: [{ title: "#1 · Support" }], edit });
  expect(await assign(1)).toMatchObject({ results: [{ status: "success" }] });
  expect(await assign(0)).toMatchObject({ results: [{ status: "conflict" }] });
  expect(edit).toHaveBeenCalledOnce();
  expect(store.tickets.get("10")).toMatchObject({ claimed_by: ownerId, owner_sync_pending: 0 });
  expect(db.prepare("SELECT count(*) FROM ticket_ownership_events").pluck().get()).toBe(1);
});

it("isolates stale and failed closures and avoids duplicating transcripts and logs on retry", async () => {
  const { request, store, guild, channel, dataDir, log } = ctx;
  store.settings.upsert({ guild_id: "1", ticket_category_id: null, staff_role_id: null, ticket_log_channel_id: "20" });
  store.tickets.create("1", "12", "89");
  store.tickets.create("1", "13", "90");
  store.tickets.claim("12", "55");
  const other = { ...channel, id: "13", delete: vi.fn() };
  guild.channels.cache.set("13", other);
  const sent: string[] = [];
  let fail = true;
  log.send.mockImplementation(async payload => {
    const title = payload.embeds[0].data.title;
    if (fail && title.includes("#4")) throw new Error("Discord unavailable");
    sent.push(title);
  });
  const close = async (ids: number[]) => (await request("bulk", { action: "close", confirmed: true,
    reason: "Resolved", items: ids.map(id => ({ id, ownerVersion: 0 })) })).json();
  expect(await close([1, 3, 4])).toMatchObject({ results: [
    { status: "success" }, { status: "conflict" }, { status: "failed" },
  ] });
  const files = () => readdirSync(join(dataDir, "transcripts"));
  expect(files()).toHaveLength(1);
  expect(store.tickets.get("13")?.status).toBe("open");
  fail = false;
  expect(await close([4])).toMatchObject({ results: [{ status: "success" }] });
  expect(await close([1, 4])).toMatchObject({ results: [{ status: "conflict" }, { status: "conflict" }] });
  expect(files()).toHaveLength(2);
  expect(sent).toEqual(["Ticket #1 closed", "Ticket #4 closed"]);
  expect(channel.delete).toHaveBeenCalledOnce();
  expect(other.delete).toHaveBeenCalledOnce();
  expect(store.tickets.get("12")?.status).toBe("open");
}, 20000);

it("limits simultaneous ticket operations and rechecks ownership before processing queued items", async () => {
  const { request, store, db, guild, member } = ctx;
  store.tickets.create("1", "12", "89");
  store.tickets.create("1", "13", "90");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  guild.members.fetch.mockResolvedValueOnce(member).mockImplementationOnce(async () => {
    await gate;
    return member;
  });
  const pending = request("bulk", { action: "priority", priority: "High",
    items: [1, 3, 4].map(id => ({ id, ownerVersion: 0 })) });
  const locks = db.prepare("SELECT count(*) FROM ticket_operations").pluck();
  try {
    await vi.waitFor(() => expect(locks.get()).toBe(2));
    store.tickets.claim("13", "55");
  } finally {
    release();
  }
  expect(await (await pending).json()).toMatchObject({ results: [
    { status: "success" }, { status: "success" }, { status: "conflict" },
  ] });
  expect(locks.get()).toBe(0);
  expect(store.tickets.get("13")?.priority).toBe("Normal");
});

function delegate() {
  const { store, member, db } = ctx;
  store.settings.upsert({ guild_id: "1", staff_role_id: "support", ticket_category_id: "category", ticket_log_channel_id: "20" });
  db.prepare("INSERT INTO dashboard_grants VALUES(?,?,?,?,?,?)").run("1", "support", 1, 0, 0, 0);
  member.permissions.has = () => false;
  const roles = new Map([["support", {}]]);
  Object.assign(member, { roles: { cache: roles }, permissions: { has: () => false, bitfield: 0n } });
  return roles;
}

it("scopes queues, macros, bulk actions and direct requests to visible tickets with matching grants", async () => {
  const { request, store, db, guild, channel, app, cookie } = ctx;
  const roles = delegate();
  const type = store.ticketTypes.list("1")[0];
  db.prepare("UPDATE ticket_types SET staff_role_id=? WHERE id=?").run("special", type.id);
  roles.set("special", {});
  store.tickets.create("1", "12", "77");
  guild.channels.cache.set("12", { ...channel, id: "12" });
  db.prepare("UPDATE tickets SET ticket_type_id=? WHERE channel_id=?").run(type.id, "12");
  const headers = { cookie };
  expect(await (await app.request("/api/me", { headers })).json()).toMatchObject({
    guilds: [{ id: "1", capabilities: { work: true, configure: false, reporting: false, archive: false } }],
  });
  for (const path of ["access", "settings", "analytics", "resources", "ticket-types", "tickets/closed", "transcripts"])
    expect((await app.request("/api/guilds/1/" + path, { headers })).status).toBe(403);
  expect((await app.request("/api/guilds/1/access/support", { method: "DELETE", headers })).status).toBe(403);
  expect((await app.request("/api/guilds/1/macros?ticketId=3", { headers })).status).toBe(404);
  expect((await request("3/stream")).status).toBe(404);
  expect((await request("3/notes", { content: "restricted" })).status).toBe(404);
  store.ticketTypes.remove("1", type.id);
  expect((await request("3/messages")).status).toBe(404);
  expect((await request("1/notes", { content: "allowed" })).status).toBe(200);
  expect(await (await request("open?counts=include")).json()).toMatchObject({ counts: { all: 1 }, tickets: [{ id: 1 }] });
  expect(await (await request("bulk", { action: "priority", priority: "High",
    items: [1, 3].map(id => ({ id, ownerVersion: 0 })) })).json()).toMatchObject({
    results: [{ status: "success" }, { status: "conflict" }],
  });
  channel.permissionsFor = () => ({ has: () => false });
  expect(await (await request("open?counts=only")).json()).toMatchObject({ counts: { all: 0 } });
  expect((await request("1/messages")).status).toBe(404);
});

it.each(["role", "grant", "visibility", "departure", "bot"])("stops a delegated stream on loss of %s", async reason => {
  const roles = delegate();
  const reader = (await ctx.request("1/stream")).body!.getReader();
  await reader.read();
  if (reason === "role") roles.clear();
  if (reason === "grant") ctx.db.prepare("DELETE FROM dashboard_grants WHERE guild_id=?").run("1");
  if (reason === "visibility") ctx.channel.permissionsFor = () => ({ has: () => false });
  if (reason === "departure") ctx.guild.members.fetch.mockRejectedValue(new Error("left"));
  if (reason === "bot") ctx.guild.client.guilds.cache.clear();
  publish(ctx.ticket, { kind: "metadata" });
  expect((await reader.read()).done).toBe(true);
  expect((await ctx.request("1/messages")).status).toBe(reason === "visibility" ? 404 : 403);
});

it("lists only staff who can work on every selected ticket", async () => {
  const { store, guild, member, request, channel } = ctx;
  store.settings.upsert({ guild_id: "1", staff_role_id: "support", ticket_category_id: null, ticket_log_channel_id: null });
  const person = (id: string, name: string, roles: string[], bot = false) => ({ id, displayName: name,
    user: { id, username: name.toLowerCase(), bot }, permissions: { has: () => false },
    roles: { cache: new Map(roles.map(role => [role, {}])) } });
  guild.members.cache = new Map([person("50", "Ren", ["support"]), person("51", "Player", []),
    person("52", "Robot", ["support"], true), person("53", "Hidden", ["support"])].map(m => [m.id, m]));
  channel.permissionsFor = ((who: { id: string }) => ({ has: () => who.id !== "53" })) as never;
  const search = vi.fn(async () => new Map([["54", person("54", "Renata", ["support"])], ["55", person("55", "Rene", [])]]));
  Object.assign(guild.members, { search });
  const names = async (query: string) => ((await (await request("staff?" + query)).json()) as { name: string }[]).map(p => p.name);

  expect(await names("tickets=1")).toEqual(["ren"]);
  expect(search).not.toHaveBeenCalled();
  expect(await names("tickets=1&q=REN")).toEqual(["ren", "renata"]);
  // Mentions need delegated dashboard access, which nobody has yet.
  expect(await names("tickets=1&for=mention")).toEqual([]);
  dashboardAccess(ctx.db).save.run("1", "support", 1, 0, 0, 0);
  expect(await names("tickets=1&for=mention")).toEqual(["ren"]);

  expect((await request("staff?tickets=1,2")).status).toBe(404);
  for (const bad of ["", "tickets=x", "tickets=" + Array(11).fill(1), "tickets=1&q=" + "x".repeat(33)])
    expect((await request("staff?" + bad)).status).toBe(400);
  member.permissions.has = () => false;
  Object.assign(member, { roles: { cache: new Map() } });
  expect((await request("staff?tickets=1")).status).toBe(403);
});

it("reports what is left to set up", async () => {
  const { app, cookie, guild, store, member } = ctx;
  const missing = vi.fn(() => ["ManageChannels"]);
  Object.assign(guild.members, { me: { permissions: { missing } } });
  const get = () => app.request("/api/guilds/1/setup", { headers: { cookie } });
  expect(await (await get()).json()).toEqual({ missing: ["Manage Channels"], done: false,
    steps: { permissions: false, category: true, routing: false, types: false, panel: false } });

  missing.mockReturnValue([]);
  store.settings.upsert({ guild_id: "1", staff_role_id: "support", ticket_category_id: "30", ticket_log_channel_id: "20" });
  const category = { id: "30", type: ChannelType.GuildCategory, permissionsFor: () => ({ has: () => false }) };
  guild.channels.cache.set("30", category as never).set("20", ctx.log as never);
  Object.assign(guild.roles, { cache: new Map([["support", {}]]) });
  expect(await (await get()).json()).toMatchObject({ steps: { permissions: true, category: false, routing: true }, done: false });

  member.permissions.has = () => false;
  Object.assign(member, { roles: { cache: new Map() } });
  expect((await get()).status).toBe(403);
});
