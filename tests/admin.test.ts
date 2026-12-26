import { type Client, PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { migrate, openDatabase } from "../src/db/index.js";
import { serverRepository } from "../src/db/servers.js";
import { createTicketStore } from "../src/interactions/tickets.js";
import { dashboardAccess } from "../src/web/access.js";
import { registerAdmin } from "../src/web/admin.js";
import { registerServer } from "../src/services/ownerAlerts.js";
import type { WebEnv } from "../src/web/auth.js";

let db: ReturnType<typeof openDatabase>;
beforeEach(() => { db = openDatabase(":memory:"); });
afterEach(() => { db.close(); });

function setup(user = "owner", ownerIds = ["owner"]) {
  const store = createTicketStore(db, { dataDir: ".", ownerIds });
  const leave = vi.fn(async () => {});
  const cache = new Map([["1", { id: "1", name: "One", icon: null, memberCount: 5, ownerId: "9", joinedAt: null, leave }]]);
  const client = { guilds: { cache }, users: { fetch: async () => ({ username: "sam" }) } } as unknown as Client;
  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => { c.set("session", { user_id: user } as never); await next(); });
  registerAdmin(app, client, store, ownerIds);
  const send = (method: string, id = "1", data?: unknown) =>
    app.request("/api/admin/servers/" + id, { method, body: JSON.stringify(data) });
  return { store, leave, app, send };
}

it("holds new servers until an owner approves them", async () => {
  const { store, app, send, leave } = setup();
  expect(store.servers.approved("1")).toBe(false); // No row yet.
  store.servers.join("1");
  expect(store.servers.approved("1")).toBe(false);
  expect(await (await app.request("/api/admin/servers")).json()).toMatchObject([{ id: "1", owner: "sam", approved: false }]);
  expect((await send("PUT", "1", { approved: "yes" })).status).toBe(400);
  expect((await send("PUT", "2", { approved: true })).status).toBe(404);
  expect((await send("PUT", "1", { approved: true })).status).toBe(200);
  store.servers.join("1"); // A restart or rejoin must not reset the decision.
  expect(store.servers.approved("1")).toBe(true);
  expect((await send("DELETE")).status).toBe(200);
  expect(leave).toHaveBeenCalledOnce();
  expect(store.servers.approved("1")).toBe(false);
});

it.each([["someone", ["owner"]], ["owner", []]])("refuses %s when the owners are %j", async (user, owners) => {
  const { app, send, leave } = setup(user, owners);
  expect((await app.request("/api/admin/servers")).status).toBe(403);
  expect((await send("PUT", "1", { approved: true })).status).toBe(403);
  expect((await send("DELETE")).status).toBe(403);
  expect(leave).not.toHaveBeenCalled();
});

it("allows every server without owners and keeps existing servers approved", () => {
  expect(serverRepository(db).approved("new")).toBe(true);
  serverRepository(db).join("before-owners");
  expect(serverRepository(db, ["owner"]).approved("before-owners")).toBe(true);
  db.exec("DROP TABLE servers; INSERT INTO guild_settings(guild_id) VALUES ('old')");
  migrate(db);
  migrate(db);
  const servers = serverRepository(db, ["owner"]);
  expect([servers.approved("old"), servers.approved("new")]).toEqual([true, false]);
});

it("gives even administrators no dashboard access to an unapproved server", () => {
  const { store } = setup();
  const policy = dashboardAccess(db, store.servers.approved);
  const member = { permissions: new PermissionsBitField(PermissionsBitField.All), roles: { cache: new Map() } };
  const resolve = () => Object.values(policy.resolve({ id: "1" } as never, member as never).capabilities);
  expect(resolve()).toEqual([false, false, false, false]);
  store.servers.set("1", true);
  expect(resolve()).toEqual([true, true, true, true]);
});

it("messages owners once per waiting server, even if one owner is unreachable", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = createTicketStore(db, { dataDir: ".", publicUrl: "https://relay.example", ownerIds: ["a", "b"] });
  const send = vi.fn(async (_id: string, _message: { content: string }) => {}).mockRejectedValueOnce(new Error("Closed DMs"));
  const client = { users: { send } } as unknown as Client;
  const guild = { id: "1", name: "My *server*", memberCount: 5 };
  await registerServer(client, store, guild, ["a", "b"]);
  await registerServer(client, store, guild, ["a", "b"]);
  expect(send.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  expect(send.mock.calls[1][1].content).toBe(
    "**My \\*server\\*** (5 members) added Relay and is waiting for approval.\nhttps://relay.example/admin");
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
  store.servers.set("2", true);
  await registerServer(client, store, { ...guild, id: "2" }, ["a", "b"]);
  await registerServer(client, createTicketStore(db), { ...guild, id: "3" });
  expect(send).toHaveBeenCalledTimes(2);
});
