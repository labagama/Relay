import { PanelAppearanceError } from "../services/panels.js";
import { InvalidTicketEmoji } from "../services/ticketEmoji.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type Database from "better-sqlite3";
import type { Client } from "discord.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createTicketStore, TicketCloseError } from "../interactions/tickets.js";
import { noteItem } from "../services/inboxBus.js";
import { styleArchivedTranscript, withStaffNotes } from "../services/transcript.js";
import { readSession, registerAuth, type WebConfig, type WebEnv } from "./auth.js";
import { dashboardAccess } from "./access.js";
import { registerAdmin } from "./admin.js";
import { registerApi } from "./api.js";

export function createApp(client: Client, db: Database.Database, config: WebConfig, shutdown?: AbortSignal) {
  const app = new Hono<WebEnv>();
  const store = createTicketStore(db, config);
  const policy = dashboardAccess(db, store.servers.approved);
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof PanelAppearanceError || error instanceof InvalidTicketEmoji || error instanceof TicketCloseError) return c.json({ error: error.message }, 400);
    console.error("Web request failed", error.name);
    return c.json({ error: "Request failed" }, 500);
  });
  app.get("/health", c => c.json({ ok: true, botReady: client.isReady() }));
  const transcriptTicket = db.prepare<[string], { id: number; guild_id: string; staff_role_id: string | null }>(`
    SELECT t.id, t.guild_id, COALESCE(tt.staff_role_id, gs.staff_role_id) AS staff_role_id
    FROM tickets t
    LEFT JOIN ticket_types tt ON tt.guild_id = t.guild_id AND tt.id = t.ticket_type_id
    LEFT JOIN guild_settings gs ON gs.guild_id = t.guild_id
    WHERE t.transcript_token = ? AND t.status = 'closed'`);

  async function staffNotes(token: string, user: string, sessionToken: string) {
    const ticket = transcriptTicket.get(token);
    if (!ticket?.staff_role_id || ticket.staff_role_id === ticket.guild_id) return [];
    const guild = client.guilds.cache.get(ticket.guild_id);
    if (!guild) return [];
    const member = await guild.members.fetch({ user, force: true }).catch(() => null);
    if (!member?.roles.cache.has(ticket.staff_role_id) || guild.available === false ||
        client.guilds.cache.get(ticket.guild_id) !== guild || !store.webSessions.isActive(sessionToken) ||
        !policy.resolve(guild, member).allows(ticket.id, "archive")) return [];
    return store.ticketNotes.list(ticket.guild_id, ticket.id).filter(note => !note.dashboard_only).map(note => noteItem(note));
  }

  app.get("/t/:token", async c => {
    const token = c.req.param("token");
    if (!/^[a-f0-9]{32}$/.test(token)) return c.notFound();
    try {
      const html = await readFile(join(config.dataDir, "transcripts", token + ".html"), "utf8");
      c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:;");
      c.header("Cache-Control", "private, no-store");
      const session = await readSession(c, store.webSessions, config.sessionSecret);
      const notes = session ? await staffNotes(token, session.user_id, session.token) : [];
      return c.body(withStaffNotes(styleArchivedTranscript(html), notes), 200, { "Content-Type": "text/html; charset=utf-8" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return c.notFound();
      throw error;
    }
  });

  app.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (origin && config.publicUrl && !["GET", "HEAD"].includes(c.req.method)
        && origin !== new URL(config.publicUrl).origin) return c.json({ error: "Invalid origin" }, 403);
    await next();
  });
  registerAuth(app, client, store.webSessions, config, policy, store.servers.approved);
  app.use("/api/*", bodyLimit({ maxSize: 65536 }));
  registerAdmin(app, client, store, config.ownerIds);
  registerApi(app, db, store, policy, shutdown);
  const root = join(import.meta.dirname, "public");
  app.get("/admin", serveStatic({ root, path: "admin.html", onFound: (_, c) => { c.header("Cache-Control", "no-store"); } }));
  if (existsSync(root)) app.get("*", serveStatic({
    root,
    onFound: (path, c) => { c.header("Cache-Control", path.endsWith(".woff2") ? "public, max-age=31536000" : "no-store"); },
  }));
  return app;
}
