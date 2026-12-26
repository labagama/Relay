import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands } from "../src/commands/index.js";
import { renderMacro } from "../src/commands/macro.js";
import { openDatabase } from "../src/db/index.js";
import { createTicketStore } from "../src/interactions/tickets.js";
import { dashboardAccess } from "../src/web/access.js";
import { registerApi } from "../src/web/api.js";
import type { WebEnv } from "../src/web/auth.js";

function setup() {
  const db = openDatabase(":memory:");
  const store = createTicketStore(db);
  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => {
    c.set("guild", { id: "1", members: { cache: new Map([["a", { user: { username: "Alex" } }]]) } } as WebEnv["Variables"]["guild"]);
    c.set("session", { user_id: "42" } as WebEnv["Variables"]["session"]);
    c.set("access", dashboardAccess(db).resolve(c.var.guild, { permissions: { has: () => true } } as never));
    await next();
  });
  registerApi(app, db, store);
  const request = (path: string, method = "GET", data?: object) =>
    app.request("/api/guilds/1/" + path, { method, body: JSON.stringify(data) });
  return { db, store, request };
}

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx?.db.close());

it("expands repeated placeholders and preserves unknown text", () => {
  expect(renderMacro("{user} {user} {ticket_id} {channel} {staff} {other}",
    { opener_id: "77", id: 12, channel_id: "10" }, "42")).toBe("<@77> <@77> #12 <#10> <@42> {other}");
});

it("validates names, isolates guilds, and preserves IDs on rename", async () => {
  const { request, store } = ctx;
  for (const name of ["", "A", "two words", "a.", "a".repeat(33), " hello"])
    expect((await request("macros", "POST", { name, content: "Hi" })).status).toBe(400);
  const data = { name: "hi_1-a", content: "Hi {user} from {staff}" };
  const foreign = store.ticketMacros.upsert({ ...data, guild_id: "2", created_by: "9" })!;
  expect((await request("macros/" + foreign.id, "DELETE")).status).toBe(404);
  const response = await request("macros", "POST", data);
  expect(response.status).toBe(201);
  const { id } = await response.json();
  expect((await request("macros", "POST", data)).status).toBe(400);
  expect(await (await request("macros/" + id, "PUT", { name: "new" })).json()).toMatchObject({ id, name: "new" });
  const ticket = store.tickets.create("1", "10", "77");
  expect(await (await request("macros?ticketId=" + ticket.id)).json()).toEqual([{ name: "new", content: "Hi <@77> from <@42>" }]);
  expect((await request("macros/" + id, "DELETE")).ok).toBe(true);
  expect(await (await request("macros")).json()).toEqual([]);
});

it("caps macros at 50 and autocomplete at 25 for authorized ticket staff", async () => {
  const { request, store } = ctx;
  for (let i = 0; i < 50; i++)
    store.ticketMacros.upsert({ guild_id: "1", name: "help" + i, content: "Hi", created_by: "1" });
  expect((await request("macros", "POST", { name: "more", content: "Hi" })).status).toBe(400);
  store.tickets.create("1", "10", "77");
  const respond = vi.fn();
  const i = { inCachedGuild: () => true, guildId: "1", channelId: "10", options: { getFocused: () => "HELP" },
    memberPermissions: { has: vi.fn().mockReturnValueOnce(false).mockReturnValue(true) }, respond };
  const autocomplete = commands.get("r")!.autocomplete!;
  await autocomplete(i as never, store);
  expect(respond).toHaveBeenCalledWith([]);
  await autocomplete(i as never, store);
  expect(respond.mock.calls[1][0]).toHaveLength(25);
});

it("persists timer settings and rejects negative or fractional durations", async () => {
  const { request } = ctx;
  const data = { sla_alert_minutes: 15, inactivity_warn_hours: 8, inactivity_close_hours: 24 };
  expect(await (await request("settings", "PUT", data)).json()).toMatchObject(data);
  for (const sla_alert_minutes of [-1, 0.1])
    expect((await request("settings", "PUT", { sla_alert_minutes })).status).toBe(400);
  expect(await (await request("settings")).json()).toMatchObject(data);
});

it("counts the full backlog, windows closures and alerts, and excludes missing response times", async () => {
  const { db, request } = ctx;
  const stats = async () => (await request("analytics?days=30")).json();
  expect(await stats()).toMatchObject({ openCount: 0, closedInWindow: 0, slaBreachCount: 0,
    avgFirstResponseSeconds: null, avgResolutionSeconds: null, openedInWindow: 0,
    responseSamples: 0, resolutionSamples: 0, longestWaitMs: null, staffLeaderboard: [] });
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(`INSERT INTO tickets
    (guild_id,channel_id,opener_id,status,created_at,claimed_by,closed_by,closed_at,first_response_at,sla_alerted_at)
    VALUES (?,?,'99',?,?,?,?,?,datetime(?,'unixepoch'),datetime(?,'unixepoch'))`);
  insert.run("1","10","closed",now-100,"a","b",now,now-80,now-90);
  insert.run("1","11","closed",now-100,"a","b",now,null,null);
  insert.run("1","12","open",now-100,"a",null,null,now-60,null);
  insert.run("1","13","open",now-4000000,null,null,null,null,null);
  insert.run("1","14","closed",now-4000000,"x","x",now-3000000,now-3000000,now-3000000);
  insert.run("2","15","open",now,"x",null,null,null,null);
  expect(await stats()).toMatchObject({ openCount: 2, closedInWindow: 2, slaBreachCount: 1,
    avgFirstResponseSeconds: 30, unknownResponders: 2, unknownTargets: 3, staffLeaderboard: [
      { userId: "b", username: "b", claimedCount: 0, closedCount: 2, avgResponseSeconds: null },
      { userId: "a", username: "Alex", claimedCount: 1, closedCount: 0, avgResponseSeconds: null },
    ] });
});

it("counts a ticket closed by its opener without crediting the customer as staff", async () => {
  const { db, request } = ctx;
  db.prepare(`INSERT INTO tickets (guild_id,channel_id,opener_id,status,closed_by,closed_at)
    VALUES (?,?,?,'closed',?,unixepoch())`).run("1", "10", "77", "77");
  expect(await (await request("analytics")).json()).toMatchObject({ closedInWindow: 1, staffLeaderboard: [] });
});

it("sends a staff reply without enabling pings and records the first response", async () => {
  const { store } = ctx;
  store.tickets.create("1", "10", "77");
  store.ticketMacros.upsert({ guild_id: "1", name: "hi", content: "Hi {user} @everyone", created_by: "42" });
  const now = Date.now();
  const send = vi.fn(async () => ({ createdTimestamp: now }));
  const i = {
    inCachedGuild: () => true, guildId: "1", channelId: "10", channel: { isSendable: () => true, send },
    user: { id: "42", tag: "Alex" }, options: { getString: () => "hi" },
    memberPermissions: { has: () => true }, deferReply: vi.fn(), editReply: vi.fn(),
  };
  await commands.get("r")!.execute(i as never, store);
  expect(i.deferReply).toHaveBeenCalledBefore(send);
  expect(send).toHaveBeenCalledWith({ content: "**@Alex** (Staff)\nHi <@77> @everyone", allowedMentions: { parse: [] } });
  expect(store.tickets.get("10")).toMatchObject({ first_response_at: new Date(now).toISOString(), first_responder_id: "42" });
});
