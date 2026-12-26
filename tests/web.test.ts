import { backfillBatch, indexTranscript } from "../src/services/transcriptSearch.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType, type Client, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRepositories } from "../src/db/repositories.js";
import { migrate, openDatabase } from "../src/db/index.js";
import { sessionRepository } from "../src/db/sessions.js";
import { buildTranscript, saveTranscript } from "../src/services/transcript.js";
import { createApp } from "../src/web/server.js";

function setup() {
  const dataDir = mkdtempSync(join(process.cwd(), ".web-test-"));
  mkdirSync(join(dataDir, "transcripts"));
  const db = openDatabase(":memory:");
  const send = vi.fn(async () => ({ id: "99" }));
  const channel = { id: "10", name: "support", type: ChannelType.GuildText,
    isSendable: () => true, permissionsFor: () => ({ has: () => false }), send };
  const guild = {
    id: "1", name: "One", icon: null, channels: { cache: new Map([["10", channel]]), fetch: async () => channel },
    roles: { cache: new Map(), everyone: { id: "1" } },
    members: { fetch: async () => ({
      id: "42", permissions: new PermissionsBitField(PermissionsBitField.All),
      roles: { cache: new Map<string, unknown>(), highest: { comparePositionTo: (role: { position: number }) => 5 - role.position } },
    }) },
  };
  const other = { ...guild, id: "2", name: "Two", members: { fetch: async () => ({
    ...await guild.members.fetch(), permissions: new PermissionsBitField(),
  }) } };
  const cache = new Map([["1", guild], ["2", other]]);
  const client = { isReady: () => false, guilds: { cache }, users: { cache: new Map() } } as unknown as Client;
  for (const item of cache.values()) Object.assign(item, { client });
  const config = {
    dataDir, clientId: "123", clientSecret: "test", sessionSecret: "secret", publicUrl: "https://relay.example",
  };
  const app = createApp(client, db, config);
  return { app, dataDir, db, client, config, cache, send };
}

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => {
  vi.unstubAllGlobals();
  ctx.db.close();
  rmSync(ctx.dataDir, { recursive: true, force: true });
});

async function login() {
  const { app } = ctx;
  const start = await app.request("/auth/login");
  const url = new URL(start.headers.get("location")!);
  expect(url.searchParams.get("scope")).toBe("identify guilds");
  expect(url.searchParams.get("redirect_uri")).toBe("https://relay.example/auth/callback");
  const state = url.searchParams.get("state");
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: "mock" }))
    .mockResolvedValueOnce(Response.json({ id: "42", username: "Alex", avatar: null }))
    .mockResolvedValueOnce(Response.json(["32", "0", "8"].map((permissions, i) =>
      ({ permissions, id: String(i + 1), name: "Guild", icon: null }))));
  vi.stubGlobal("fetch", fetchMock);
  const callback = await app.request("/auth/callback?code=test&state=" + state, {
    headers: { cookie: start.headers.get("set-cookie")!.split(";")[0] },
  });
  expect(callback.status).toBe(302);
  const session = callback.headers.getSetCookie().find(s => s.startsWith("relay_session="))!;
  for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=604800"]) expect(session).toContain(attr);
  return session.split(";")[0];
}

it("reports bot readiness before login", async () => {
  const response = await ctx.app.request("/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, botReady: false });
});

it("serves transcript HTML with a restrictive CSP", async () => {
  const token = "ab12".repeat(8);
  writeFileSync(join(ctx.dataDir, "transcripts", token + ".html"), "<p>Test</p>");
  const response = await ctx.app.request("/t/" + token);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:;");
  expect(await response.text()).toBe("<p>Test</p>");
});

it("adds private notes only for a signed-in member with the current ticket staff role", async () => {
  const { db, dataDir, app, cache } = ctx;
  const html = buildTranscript({ id: 1, channel: "help", opener: "Sam", closedBy: "Jo", reason: "Done" }, []);
  const token = await saveTranscript(dataDir, html);
  db.prepare("INSERT INTO guild_settings (guild_id, staff_role_id) VALUES (?, ?)").run("1", "70");
  db.prepare("INSERT INTO tickets (guild_id, channel_id, opener_id, status, transcript_token) VALUES (?,?,?,?,?)")
    .run("1", "10", "9", "closed", token);
  db.prepare("INSERT INTO ticket_notes (ticket_id, guild_id, author_id, author_name, content) VALUES (?,?,?,?,?)")
    .run(1, "1", "42", "<Jo>", "private <script>$&");
  const notes = createRepositories(db).ticketNotes;
  const privateNote = { guild_id: "1", ticket_id: 1, author_id: "42", author_name: "Jo" };
  notes.add({ ...privateNote, content: "dashboard mention" }, ["123456789012345678"]);
  notes.add({ ...privateNote, content: "dashboard handover" }, [], true);
  const guild = cache.get("1")!;
  const member = await guild.members.fetch();
  const fetchMember = vi.spyOn(guild.members, "fetch").mockResolvedValue(member);
  const view = async (cookie = "") => (await app.request("/t/" + token, { headers: { cookie } })).text();
  expect(await view()).toBe(html);
  expect(fetchMember).not.toHaveBeenCalled();
  const cookie = await login();
  expect(await view(cookie)).toBe(html); // Manage Guild alone is insufficient.
  expect(fetchMember).toHaveBeenCalledWith({ user: "42", force: true });
  db.prepare("UPDATE web_sessions SET guilds_json = ?").run("[]");
  member.roles.cache.set("70", {});
  const staff = await view(cookie);
  expect(staff).toContain("Staff notes");
  expect(staff).not.toContain("dashboard mention");
  expect(staff).not.toContain("dashboard handover");
  expect(staff).not.toContain("123456789012345678");
  expect(staff).toContain("&lt;Jo&gt;");
  expect(staff).toContain("Private staff note");
  expect(staff).not.toContain("No messages in this ticket.");
  expect(staff.split("private &lt;script&gt;$&amp;")).toHaveLength(3);
  db.prepare("INSERT INTO ticket_types (guild_id, name, slug, staff_role_id) VALUES (?,?,?,?)")
    .run("1", "Support", "support", "71");
  db.prepare("UPDATE tickets SET ticket_type_id = ?").run(1);
  expect(await view(cookie)).toBe(html);
  member.roles.cache.set("71", {});
  expect(await view(cookie)).toContain("Staff notes");
  member.permissions = new PermissionsBitField();
  expect(await view(cookie)).toBe(html); // Staff role alone cannot read private archive notes.
  fetchMember.mockRejectedValueOnce(new Error("Discord unavailable"));
  expect(await view(cookie)).toBe(html);
  db.prepare("UPDATE web_sessions SET expires_at = ?").run(0);
  expect(await view(cookie)).toBe(html);
  expect(await view()).toBe(html);
});

it("recolors old archives without touching message text", async () => {
  const token = "ab35".repeat(8);
  writeFileSync(join(ctx.dataDir, "transcripts", token + ".html"), "<style>body{background:#09090b}</style><p>#09090b</p>");
  const response = await ctx.app.request("/t/" + token);
  expect(await response.text()).toBe("<style>body{background:#0f172a}</style><p>#09090b</p>");
});

it("removes old message dividers only from the hosted stylesheet", async () => {
  const token = "ab34".repeat(8);
  const rule = "article+article{border-top:1px solid #25252c}";
  const html = `<style>${rule}\n.avatar{}</style><p>${rule}</p>`;
  writeFileSync(join(ctx.dataDir, "transcripts", token + ".html"), html);
  const response = await ctx.app.request("/t/" + token);
  expect(await response.text()).toBe(`<style>article+article{padding-top:0}\n.avatar{}</style><p>${rule}</p>`);
});

it.each(["../secret", "..%2Fsecret", "bad", "A".repeat(32), "a".repeat(32)])("rejects missing or invalid %s", async token => {
  writeFileSync(join(ctx.dataDir, "secret.html"), "private");
  expect((await ctx.app.request("/t/" + token)).status).toBe(404);
});

it.each(["/api/me", "/api/guilds/1/resources", "/api/guilds/1/settings", "/api/unknown"])(
  "requires authentication for %s", async path => {
    expect((await ctx.app.request(path)).status).toBe(401);
  });

it("serves the admin page but guards its data and returns there after login", async () => {
  const page = await ctx.app.request("/admin");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Relay admin");
  expect((await ctx.app.request("/api/admin/servers")).status).toBe(401);
  expect((await ctx.app.request("/api/admin/servers", { headers: { cookie: await login() } })).status).toBe(403);
  const state = async (path: string) =>
    new URL((await ctx.app.request(path)).headers.get("location")!).searchParams.get("state");
  expect(await state("/auth/login?next=admin")).toMatch(/^[a-f0-9]{64}\.admin$/);
  expect(await state("/auth/login?next=//evil.example")).toMatch(/^[a-f0-9]{64}$/);
});

it("rejects mismatched OAuth state before exchanging the code", async () => {
  vi.stubGlobal("fetch", vi.fn());
  const res = await ctx.app.request("/auth/callback?state=wrong&code=test", { headers: { cookie: "relay_state=original" } });
  expect(res.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});

it("requires both admin rights and current bot membership", async () => {
  const headers = { cookie: await login() };
  const me = await ctx.app.request("/api/me", { headers });
  expect(await me.json()).toMatchObject({ user: { id: "42" }, guilds: [{ id: "1" }], inviteUrl: expect.stringContaining("permissions=") });
  for (const id of ["2", "3"]) {
    expect((await ctx.app.request("/api/guilds/" + id + "/settings", { headers, method: "PUT" })).status).toBe(403);
  }
  ctx.cache.delete("1");
  expect((await ctx.app.request("/api/guilds/1/resources", { headers })).status).toBe(403);
});

it("refreshes promotions, revocations and bot moves without a new login", async () => {
  const headers = { cookie: await login() };
  const list = async () => (await (await ctx.app.request("/api/me", { headers })).json()).guilds;
  const first = ctx.cache.get("1")!;
  const second = ctx.cache.get("2")!;
  expect(await list()).toMatchObject([{ id: "1" }]);
  const member = await first.members.fetch();
  vi.spyOn(second.members, "fetch").mockResolvedValue(member);
  vi.spyOn(first.members, "fetch").mockResolvedValue({ ...member, permissions: new PermissionsBitField() });
  expect(await list()).toMatchObject([{ id: "2", name: "Two" }]);
  expect((await ctx.app.request("/api/guilds/2/settings", { headers })).status).toBe(200);
  ctx.cache.delete("2");
  ctx.cache.set("4", { ...second, id: "4", name: "New" });
  expect(await list()).toMatchObject([{ id: "4", name: "New" }]);
});

it("rechecks current Discord membership and permissions even with an unexpired admin session", async () => {
  const headers = { cookie: await login() };
  const guild = ctx.cache.get("1")!;
  const member = await guild.members.fetch();
  const fetchMember = vi.spyOn(guild.members, "fetch").mockResolvedValue(member);
  const settings = () => ctx.app.request("/api/guilds/1/settings", { headers });
  member.permissions = new PermissionsBitField(PermissionFlagsBits.Administrator);
  expect((await settings()).status).toBe(200);
  member.permissions = new PermissionsBitField(PermissionFlagsBits.ManageGuild);
  expect((await settings()).status).toBe(200);
  member.permissions = new PermissionsBitField(PermissionFlagsBits.ManageRoles);
  expect((await settings()).status).toBe(403);
  fetchMember.mockRejectedValueOnce(Object.assign(new Error("Member left"), { code: 10007 }));
  expect((await settings()).status).toBe(403);
  expect(fetchMember).toHaveBeenCalledTimes(4);
  expect(fetchMember).toHaveBeenCalledWith({ user: "42", force: true });
});

it("persists sessions across app restarts and revokes them on logout", async () => {
  const headers = { cookie: await login() };
  const app = createApp(ctx.client, ctx.db, ctx.config);
  expect((await app.request("/api/me", { headers })).status).toBe(200);
  expect((await app.request("/auth/logout", { method: "POST", headers })).status).toBe(200);
  expect((await app.request("/api/me", { headers })).status).toBe(401);
});

it("rejects expired sessions", async () => {
  const headers = { cookie: await login() };
  sessionRepository(ctx.db).cleanupExpired(Math.floor(Date.now() / 1000) + 604801);
  expect((await ctx.app.request("/api/me", { headers })).status).toBe(401);
});

it("saves settings, edits ticket types and publishes a persisted panel", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const request = (path: string, method = "GET", data?: unknown) =>
    ctx.app.request("/api/guilds/1/" + path, { method, headers, body: JSON.stringify(data) });
  const settings = await request("settings", "PUT", { ticket_log_channel_id: "10", dm_transcript_to_opener: true });
  expect(await settings.json()).toMatchObject({ ticket_log_channel_id: "10", dm_transcript_to_opener: 1 });
  const created = await request("ticket-types", "POST", { name: "Help", form_questions: [{ label: "Why?" }] });
  expect(created.status).toBe(201);
  const { id } = await created.json();
  const path = "ticket-types/" + id;
  for (const form_questions of [Array(6).fill({ label: "a" }), [{ label: "a".repeat(46) }],
    [{ label: "a", placeholder: "b".repeat(101) }]]) {
    expect((await request(path, "PUT", { form_questions })).status).toBe(400);
  }
  const edited = await request(path, "PUT", { allow_opener_close: false });
  expect(await edited.json()).toMatchObject({ allow_opener_close: 0, form_questions: [{ label: "Why?" }] });
  const panel = await request("panels/publish", "POST", {
    channel_id: "10", layout: "buttons", title: "Support", description: "Open here", type_ids: [id],
  });
  expect(panel.status).toBe(201);
  expect(ctx.send).toHaveBeenCalledOnce();
  expect(ctx.db.prepare("SELECT message_id FROM ticket_panels").get()).toEqual({ message_id: "99" });
  expect((await request(path, "DELETE")).status).toBe(200);
  expect((await request(path, "DELETE")).status).toBe(404);
});

it("validates, sends and saves ticket panel appearance", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const post = (path: string, data: object) => ctx.app.request("/api/guilds/1/" + path,
    { method: "POST", headers, body: JSON.stringify(data) });
  const { id } = await (await post("ticket-types", { name: "Help" })).json();
  const publish = (options: object) => post("panels/publish", {
    channel_id: "10", layout: "select", title: "Support", description: "Open here", type_ids: [id], ...options,
  });
  for (const bad of [{ color: "red" }, { image: "file:///test" }, { thumbnail: "http://example.org" },
    { footer: "x".repeat(2049) }, { description: "x".repeat(4096), footer: "y".repeat(2048) }])
    expect((await publish(bad)).status).toBe(400);
  expect(ctx.send).not.toHaveBeenCalled();
  const appearance = { color: "#123456", footer: "Support hours", thumbnail: "https://example.org/t.png",
    image: "https://example.org/banner.png" };
  expect((await publish(appearance)).status).toBe(201);
  expect(JSON.parse(JSON.stringify(ctx.send.mock.calls[0][0])).embeds[0]).toMatchObject({
    color: 0x123456, footer: { text: appearance.footer }, thumbnail: { url: appearance.thumbnail },
    image: { url: appearance.image },
  });
  expect(JSON.parse(ctx.db.prepare("SELECT appearance_json FROM ticket_panels").pluck().get() as string)).toEqual(appearance);
});

it("offers staff roles independently of self-roles and only accepts dedicated private ticket logs", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const guild = ctx.cache.get("1")!;
  const log = guild.channels.cache.get("10")!;
  guild.roles.cache.set("1", { id: "1", guild, name: "@everyone", editable: false });
  guild.roles.cache.set("20", { id: "20", guild, name: "Support", editable: false });
  guild.channels.cache.set("11", { ...log, id: "11", name: "public", permissionsFor: () => ({ has: () => true }) });
  guild.channels.cache.set("12", { ...log, id: "12", name: "ticket" });
  ctx.db.prepare("INSERT INTO tickets (guild_id,channel_id,opener_id) VALUES (?,?,?)").run("1", "12", "77");
  const save = (id: string) => ctx.app.request("/api/guilds/1/settings", {
    method: "PUT", headers, body: JSON.stringify({ ticket_log_channel_id: id, staff_role_id: "20" }),
  });
  expect((await save("10")).status).toBe(200);
  expect((await save("11")).status).toBe(400);
  expect((await save("12")).status).toBe(400);
  const settings = await ctx.app.request("/api/guilds/1/settings", { headers });
  expect(await settings.json()).toMatchObject({ ticket_log_channel_id: "10", staff_role_id: "20" });
  const resources = await ctx.app.request("/api/guilds/1/resources", { headers });
  expect(await resources.json()).toMatchObject({
    roles: [], staffRoles: [{ id: "20", name: "Support" }], logChannels: [{ id: "10", name: "support" }],
  });
});

it("saves the initial status message and stops monitoring on deletion", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ online: false })));
  const path = "/api/guilds/1/status";
  const data = { channel_id: "10", server_address: "mc.example" };
  const response = await ctx.app.request(path, { headers, method: "PUT", body: JSON.stringify(data) });
  expect(response.status).toBe(200);
  expect(ctx.send).toHaveBeenCalledOnce();
  expect(await (await ctx.app.request(path, { headers })).json()).toMatchObject({ ...data, message_id: "99" });
  expect((await ctx.app.request(path, { headers, method: "DELETE" })).status).toBe(200);
  expect(await (await ctx.app.request(path, { headers })).json()).toBeNull();
});

it("checks both role hierarchies before publishing self-role buttons", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const guild = ctx.cache.get("1")!;
  const role = { id: "20", guild, name: "Updates", editable: false, position: 5 };
  guild.roles.cache.set(role.id, role);
  const publish = () => ctx.app.request("/api/guilds/1/roles/publish", {
    method: "POST", headers, body: JSON.stringify({ channel_id: "10", role_ids: ["20"], title: "Roles" }),
  });
  expect((await publish()).status).toBe(400);
  role.editable = true;
  expect((await publish()).status).toBe(400);
  expect(ctx.send).not.toHaveBeenCalled();
  role.position = 4;
  expect((await publish()).status).toBe(201);
  expect(JSON.stringify(ctx.send.mock.calls)).toContain("role:toggle:20");
});

it("resolves ticket shortcodes and reports invalid saved emojis before sending", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const request = (path: string, method = "GET", data?: unknown) =>
    ctx.app.request("/api/guilds/1/" + path, { method, headers, body: JSON.stringify(data) });
  expect((await (await request("ticket-shortcodes")).json())[":fire:"]).toBe("🔥");
  const created = await request("ticket-types", "POST", { name: "Support", emoji: ":fire:" });
  const { id, emoji } = await created.json();
  expect(emoji).toBe("🔥");
  for (const value of ["👩🏽‍💻", "<a:wave:123456789012345678>", "123456789012345678"]) {
    const edited = await request("ticket-types/" + id, "PUT", { emoji: value });
    expect(await edited.json()).toMatchObject({ emoji: value });
  }
  for (const value of ["🔥🔥", ":unknown_relay_emoji:", "abc"]) {
    expect((await request("ticket-types/" + id, "PUT", { emoji: value })).status).toBe(400);
  }
  const legacy = ctx.db.prepare("UPDATE ticket_types SET emoji = ? WHERE id = ?");
  legacy.run(":fire:", id);
  expect(await (await request("ticket-types")).json()).toContainEqual(expect.objectContaining({ id, emoji: "🔥" }));
  legacy.run(":unknown_relay_emoji:", id);
  const panel = await request("panels/publish", "POST", {
    channel_id: "10", layout: "buttons", title: "Support", description: "Open here", type_ids: [id],
  });
  expect(panel.status).toBe(400);
  expect((await panel.json()).error).toContain('Invalid emoji for "Support"');
  expect(ctx.send).not.toHaveBeenCalled();
});

it("validates and stores server-wide self-role cooldowns", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const path = "/api/guilds/1/roles/settings";
  const read = async () => (await ctx.app.request(path, { headers })).json();
  const save = (cooldown_seconds: unknown) => ctx.app.request(path, {
    headers, method: "PUT", body: JSON.stringify({ cooldown_seconds }),
  });
  expect(await read()).toEqual({ cooldown_seconds: 30 });
  for (const value of [-1, 3601, 1.5, "30"]) expect((await save(value)).status).toBe(400);
  expect((await save(0)).status).toBe(200);
  expect(await read()).toEqual({ cooldown_seconds: 0 });
});

it("publishes styled role buttons in rows and persists the Discord payload", async () => {
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const guild = ctx.cache.get("1")!;
  for (const id of ["20", "21"]) guild.roles.cache.set(id, { id, guild, editable: true, name: "Updates", position: 4 });
  const publish = (options: object) => ctx.app.request("/api/guilds/1/roles/publish", {
    method: "POST", headers, body: JSON.stringify({ channel_id: "10", role_ids: ["20", "21"], title: "Roles", ...options }),
  });
  for (const bad of [{ buttons_per_row: 0 }, { color: "red" }, { image: "file:///test" },
    { buttons: { 20: { style: "Link" } } }, { description: "x".repeat(4096), footer: "y".repeat(2048) }])
    expect((await publish(bad)).status).toBe(400);
  expect(ctx.send).not.toHaveBeenCalled();
  const image = "https://example.com/image.png";
  expect((await publish({ buttons_per_row: 1, image, thumbnail: image, footer: "Pick one", color: "#112233",
    buttons: { 20: { label: "News", style: "Success", emoji: ":fire:" } } })).status).toBe(201);
  const payload = JSON.parse(ctx.db.prepare("SELECT payload_json FROM self_role_panels").pluck().get() as string);
  expect(ctx.send).toHaveBeenCalledOnce();
  expect(payload.embeds[0]).toMatchObject({ color: 0x112233, image: { url: image }, thumbnail: { url: image }, footer: { text: "Pick one" } });
  expect(payload.components).toMatchObject([
    { components: [{ custom_id: "role:toggle:20", label: "News", style: 3, emoji: { name: "🔥" } }] },
    { components: [{ custom_id: "role:toggle:21", label: "Updates", style: 2 }] },
  ]);
});

it.each(["/", "/app.js?v=2", "/refresh.js?v=2", "/inbox.js?v=2", "/styles.css?v=2"])(
  "prevents stale dashboard assets after rebuilds for %s", async path => {
    const response = await ctx.app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await response.text();
  },
);

it("protects the archive and handles absent, malformed and missing transcripts", async () => {
  const { app, db } = ctx;
  const path = "/api/guilds/1/tickets/closed";
  const headers = { cookie: await login() };
  expect((await app.request(path)).status).toBe(401);
  expect((await app.request(path.replace("/1/", "/2/"), { headers })).status).toBe(403);
  const insert = db.prepare(`INSERT INTO tickets(guild_id,channel_id,opener_id,status,closed_at,transcript_token)
    VALUES ('1',?,'77','closed',86399,?)`);
  insert.run("1", null);
  insert.run("2", "../outside");
  insert.run("3", "a".repeat(32));
  const get = (query: string) => app.request(path + "?" + query, { headers });
  expect(await (await get("from=1970-01-01&to=1970-01-01")).json()).toMatchObject({ tickets: [
    { unavailable: "Transcript file unavailable" }, { unavailable: "Invalid transcript reference" },
    { unavailable: "No transcript recorded" },
  ] });
  expect(await (await get("from=1970-01-02")).json()).toMatchObject({ tickets: [] });
  for (const query of ["page=0", "to=2025-02-29", "owner=x", "from=2025-01-01&to=2024-01-01"])
    expect((await get(query)).status).toBe(400);
});

it("resumes legacy indexing, reports guild coverage and serves only escaped public matches", async () => {
  const { db, dataDir, app } = ctx;
  const headers = { cookie: await login() };
  const path = "/api/guilds/1/tickets/closed";
  const get = async (phrase = "") => (await app.request(path + "?phrase=" + encodeURIComponent(phrase), { headers })).json();
  const insert = db.prepare(`INSERT INTO tickets(guild_id,channel_id,opener_id,status,transcript_token)
    VALUES(?,?,'77','closed',?)`);
  const html = (id: number) => buildTranscript({ id, channel: "help", opener: "user", closedBy: "staff", reason: "metadata" },
    [{ author: "author", timestamp: 1000, content: "Reset password <img onerror='bad'> " + "a".repeat(32) }]);
  const token = await saveTranscript(dataDir, html(1));
  insert.run("1", "1", token);
  insert.run("1", "2", "b".repeat(32));
  insert.run("1", "3", await saveTranscript(dataDir, "<p>Reset password</p>"));
  insert.run("2", "4", await saveTranscript(dataDir, html(4)));
  expect((await get()).tickets).toHaveLength(3);
  expect(await backfillBatch(db, dataDir, 1)).toBe(1);
  expect((await get()).coverage).toEqual({ indexed: 1, pending: 2, skipped: 0 });
  expect(await backfillBatch(db, dataDir)).toBe(3);
  expect(await backfillBatch(db, dataDir)).toBe(0);
  expect(await get("reset password")).toMatchObject({
    tickets: [{ id: 1, snippet: "Reset password &lt;img onerror=&#39;bad&#39;&gt;  " }],
    coverage: { indexed: 1, pending: 0, skipped: 2 },
  });
  for (const phrase of ["metadata", "author", "a".repeat(32)]) expect((await get(phrase)).tickets).toEqual([]);
  expect((await app.request(path + "?phrase=" + "a".repeat(201), { headers })).status).toBe(400);
  rmSync(join(dataDir, "transcripts", token + ".html"));
  expect((await get("reset password")).tickets).toEqual([]);
  expect(db.prepare("SELECT rowid FROM transcript_search").pluck().all()).toEqual([4]);
});

it("keeps archive search, history and reporting separate and requires confirmed deletion plus explicit access", async () => {
  const { db, app, cache, dataDir } = ctx;
  const guild = cache.get("1")!;
  guild.roles.cache.set("70", { id: "70" });
  const headers = { cookie: await login(), "Content-Type": "application/json" };
  const request = (path: string, method = "GET", data?: object) =>
    app.request("/api/guilds/1/" + path, { method, headers, body: JSON.stringify(data) });
  const manager = await guild.members.fetch();
  const staff = { ...manager, permissions: new PermissionsBitField() };
  staff.roles.cache.set("70", {});
  const fetchMember = vi.spyOn(guild.members, "fetch").mockResolvedValue(manager);
  const grant = { work: false, archive: true, reporting: false, deleted: false };
  expect((await request("access/1", "PUT", grant)).status).toBe(400);
  expect((await request("access/70", "PUT", grant)).status).toBe(200);
  db.prepare("INSERT INTO guild_settings(guild_id,staff_role_id) VALUES(?,?)").run("1", "70");
  for (const id of [1, 2]) {
    const token = await saveTranscript(dataDir, "<p>Public</p>");
    db.prepare(`INSERT INTO tickets(id,guild_id,channel_id,opener_id,status,closed_at,transcript_token)
      VALUES(?,?,?,?,'closed',unixepoch(),?)`).run(id, "1", String(id + 10), "77", token);
    indexTranscript(db, id, token, ["needle " + id]);
  }
  createRepositories(db).tickets.channelDeleted(1);
  migrate(db);
  migrate(db);
  fetchMember.mockResolvedValue(staff);
  const search = async () => (await request("tickets/closed?phrase=needle")).json();
  expect(await search()).toEqual({ tickets: [], hasNext: false });
  expect((await request("analytics")).status).toBe(403);
  expect((await request("tickets/open")).status).toBe(403);
  expect((await request("access/70", "PUT", { ...grant, deleted: true })).status).toBe(403);
  fetchMember.mockResolvedValue(manager);
  expect((await request("access/70", "PUT", { ...grant, deleted: true, reporting: true })).status).toBe(200);
  fetchMember.mockResolvedValue(staff);
  expect(await search()).toMatchObject({ tickets: [{ id: 1, snippet: "needle 1" }], hasNext: false });
  expect((await request("tickets/closed/1/history")).status).toBe(200);
  expect((await request("tickets/closed/2/history")).status).toBe(404);
  expect(await (await request("analytics")).json()).toMatchObject({ openedInWindow: 1, closedInWindow: 1 });
  fetchMember.mockResolvedValue(manager);
  expect((await request("access/70", "DELETE")).status).toBe(200);
  fetchMember.mockResolvedValue(staff);
  expect((await request("tickets/closed")).status).toBe(403);
});
