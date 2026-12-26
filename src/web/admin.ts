import type { Client } from "discord.js";
import type { Hono } from "hono";
import type { TicketStore } from "../interactions/tickets.js";
import type { WebEnv } from "./auth.js";

// Runs after the /api/* session check. Only OWNER_IDS accounts get past the first handler.
export function registerAdmin(app: Hono<WebEnv>, client: Client, store: TicketStore, ownerIds: readonly string[] = []) {
  app.use("/api/admin/*", async (c, next) => {
    if (!ownerIds.includes(c.var.session.user_id)) return c.json({ error: "Owners only" }, 403);
    await next();
  });
  app.get("/api/admin/servers", async c => {
    const servers = await Promise.all([...client.guilds.cache.values()].map(async guild => ({
      id: guild.id, name: guild.name, icon: guild.icon, members: guild.memberCount,
      owner: (await client.users.fetch(guild.ownerId).catch(() => null))?.username ?? guild.ownerId,
      joinedAt: guild.joinedAt, approved: store.servers.approved(guild.id),
    })));
    return c.json(servers.sort((a, b) => Number(a.approved) - Number(b.approved) || a.name.localeCompare(b.name)));
  });
  app.put("/api/admin/servers/:id", async c => {
    const guild = client.guilds.cache.get(c.req.param("id"));
    if (!guild) return c.json({ error: "Relay is not in this server." }, 404);
    const data = await c.req.json<{ approved?: unknown } | null>().catch(() => null);
    if (typeof data?.approved !== "boolean") return c.json({ error: "Expected approved to be a boolean" }, 400);
    store.servers.set(guild.id, data.approved);
    return c.json({ ok: true });
  });
  app.delete("/api/admin/servers/:id", async c => {
    const guild = client.guilds.cache.get(c.req.param("id"));
    if (!guild) return c.json({ error: "Relay is not in this server." }, 404);
    await guild.leave();
    // Inviting Relay again needs a new approval. Tickets and settings stay in the database.
    store.servers.remove(guild.id);
    return c.json({ ok: true });
  });
}
