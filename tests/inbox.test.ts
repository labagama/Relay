import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ChannelType, Collection, type Client } from "discord.js";
import { generateSignedCookie } from "hono/cookie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { createTicketStore } from "../src/interactions/tickets.js";
import { inboxBus, messageItem, publish, stopInboxStreams } from "../src/services/inboxBus.js";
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
  expect(first.last_staff_message_at).toBe(first.first_response_at);
  await request("1/reply", { content: "again" });
  expect(store.tickets.get("10")?.first_response_at).toBe(first.first_response_at);
});

it("allows dashboard takeover and unclaim while Discord claims stay exclusive", async () => {
  const { request, store } = ctx;
  const listener = vi.fn();
  store.tickets.claim("10", "previous");
  inboxBus.once("1:1", listener);
  expect((await request("1/claim", {})).status).toBe(200);
  expect(listener).toHaveBeenCalledWith({ kind: "status", status: "open", claimed_by: "42" });
  expect(store.tickets.claim("10", "other")).toBe(false);
  inboxBus.once("1:1", listener);
  expect((await request("1/unclaim", {})).status).toBe(200);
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
  expect(await transcript.text()).not.toContain("confidential-note");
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
  messages.set("9", message);
  messages.set("10", { ...message, id: "10", createdTimestamp: 200, reference: { messageId: "9" } });
  expect(await (await request("open")).json()).toMatchObject([{ openerUsername: "Pat", openerAvatar: "avatar",
    claimedByUsername: "Sam", channelId: "10", lastMessagePreview: "@Pat #help", formAnswers: [] }]);
  expect(await (await request("1/messages")).json()).toMatchObject([
    { canEdit: false, attachments: [{ isImage: true, contentType: "image/png" }],
      embeds: [{ title: "title", imageUrl: "image" }], stickers: [{ name: "wave" }] },
    { replyTo: { id: "9", authorName: "Pat", preview: "@Pat #help" } },
  ]);
});
