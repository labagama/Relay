import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { migrate, openDatabase } from "../src/db/index.js";
import { createRepositories } from "../src/db/repositories.js";

const slaDefaults = { sla_alert_minutes: 0, inactivity_warn_hours: 0, inactivity_close_hours: 0 };

let db: ReturnType<typeof openDatabase>;
let repos: ReturnType<typeof createRepositories>;

beforeEach(() => {
  db = openDatabase(":memory:");
  repos = createRepositories(db);
});

afterEach(() => db.close());

it("creates all application tables and enables foreign keys", () => {
  const tables = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).pluck().all();
  expect(tables).toEqual([
    "forum_resolution_links", "forum_rules", "forum_triggered_posts", "guild_settings", "migrated_status_guilds", "monitor_checks",
    "monitors", "self_role_changes", "self_role_panels", "self_role_settings", "status_monitors", "ticket_macros", "ticket_notes", "ticket_panels", "ticket_types", "tickets", "web_sessions",
  ]);
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
});

it("upserts settings independently for each guild", () => {
  const settings = {
    guild_id: "g1",
    ticket_category_id: "category",
    ticket_log_channel_id: "log",
    staff_role_id: null,
  };
  repos.settings.upsert(settings);
  repos.settings.upsert({ ...settings, guild_id: "g2" });
  const updated = { ...settings, staff_role_id: "staff", dm_transcript_to_opener: 1 } as const;
  repos.settings.upsert(updated);
  repos.settings.upsert({ ...settings, staff_role_id: "staff" });
  expect(repos.settings.get("g1")).toEqual({ ...updated, ...slaDefaults });
  expect(repos.settings.get("g2")).toEqual({ ...settings, ...slaDefaults, guild_id: "g2", dm_transcript_to_opener: 0 });
});

it("creates, claims and closes a ticket while preserving its history", () => {
  const { tickets } = repos;
  const ticket = tickets.create("guild", "channel", "user");
  expect(ticket).toMatchObject({
    id: 1, status: "open", claimed_by: null, closed_at: null, created_at: expect.any(Number),
  });
  expect(tickets.findOpen("guild", "user")).toEqual(ticket);
  expect(tickets.findOpen("other", "user")).toBeUndefined();
  expect(() => tickets.create("guild", "channel", "other")).toThrow(/UNIQUE/);
  expect(tickets.claim("channel", "staff")).toBe(true);
  expect(tickets.claim("channel", "other")).toBe(false);
  expect(tickets.close("channel")).toBe(true);
  expect(tickets.close("channel")).toBe(false);
  expect(tickets.findOpen("guild", "user")).toBeUndefined();
  expect(tickets.get("channel")).toEqual({
    ...ticket, claimed_by: "staff", status: "closed", closed_at: expect.any(Number),
  });
});

it("creates, reads, updates and removes a status monitor", () => {
  const { monitors } = repos;
  const monitor = {
    guild_id: "guild",
    channel_id: "channel",
    message_id: "message",
    server_address: "mc.example.org",
    display_name: "Player's server",
    last_payload_hash: null,
  };
  monitors.upsert(monitor);
  expect(monitors.get("guild")).toEqual(monitor);
  const updated = { ...monitor, message_id: "new", last_payload_hash: "hash" };
  monitors.upsert(updated);
  expect(monitors.list()).toEqual([updated]);
  expect(monitors.remove("guild")).toBe(true);
  expect(monitors.get("guild")).toBeUndefined();
  expect(monitors.list()).toEqual([]);
});

it("upgrades V1 twice without losing settings, ticket history or monitors", () => {
  db.close();
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE guild_settings (guild_id TEXT PRIMARY KEY, ticket_category_id TEXT,
      ticket_log_channel_id TEXT, staff_role_id TEXT);
    INSERT INTO guild_settings VALUES ('g', 'category', 'log', 'staff');
    CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL UNIQUE, opener_id TEXT NOT NULL, claimed_by TEXT,
      status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL DEFAULT (unixepoch()), closed_at INTEGER);
    INSERT INTO tickets VALUES (9, 'g', 'channel', 'user', 'staff', 'closed', 10, 20);
    CREATE TABLE status_monitors (guild_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL, server_address TEXT NOT NULL, display_name TEXT, last_payload_hash TEXT);
    INSERT INTO status_monitors VALUES ('g', 'status', 'msg', 'example.org', NULL, 'hash');
  `);
  migrate(db);
  migrate(db);
  repos = createRepositories(db);
  expect(repos.settings.get("g")).toEqual({
    guild_id: "g", ticket_category_id: "category", ticket_log_channel_id: "log",
    staff_role_id: "staff", dm_transcript_to_opener: 0, ...slaDefaults,
  });
  expect(repos.tickets.get("channel")).toEqual({
    id: 9, guild_id: "g", channel_id: "channel", opener_id: "user", claimed_by: "staff",
    status: "closed", created_at: 10, closed_at: 20, ticket_type_id: null, transcript_token: null,
    close_reason: null, closed_by: null, form_answers_json: "[]",
    first_response_at: null, last_message_at: null, last_opener_message_at: null,
    last_staff_message_at: null, sla_alerted_at: null, inactivity_warned_at: null, channel_delete_at: null,
  });
  expect(repos.monitors.get("g")).toMatchObject({ server_address: "example.org", last_payload_hash: "hash" });
  expect(repos.ticketTypes.list("g")).toMatchObject([{ name: "General Support" }]);
});

it("seeds only empty guilds and round-trips ticket type questions and overrides", () => {
  const { settings, ticketTypes } = repos;
  const config = { guild_id: "g", ticket_category_id: "cat", ticket_log_channel_id: "log", staff_role_id: "s" };
  settings.upsert(config);
  settings.upsert(config);
  expect(ticketTypes.list("g")).toMatchObject([{
    name: "General Support", allow_opener_close: 1, form_questions: [], category_id: null, staff_role_id: null,
  }]);
  const input = {
    guild_id: "other", name: "Billing", slug: "billing", description: null, emoji: null,
    button_style: "Success" as const, category_id: "billing", staff_role_id: "finance",
    welcome_message: "Welcome", allow_opener_close: 0 as const, sort_order: 2,
    form_questions: [{ label: "What's your invoice ID?", required: true }],
  };
  const type = ticketTypes.create(input);
  settings.upsert({ ...config, guild_id: "other" });
  expect(ticketTypes.list("other")).toEqual([{ ...input, id: type.id }]);
  expect(ticketTypes.get("g", type.id)).toBeUndefined();
  expect(ticketTypes.update({ ...type, guild_id: "g" })).toBe(false);
  const updated = { ...type, form_questions: [{ label: "Order number" }] };
  expect(ticketTypes.update(updated)).toBe(true);
  expect(ticketTypes.get("other", type.id)).toEqual(updated);
  expect(ticketTypes.remove("g", type.id)).toBe(false);
  expect(ticketTypes.remove("other", type.id)).toBe(true);
  expect(ticketTypes.list("other")).toEqual([]);
});

it("stores ordered panel type IDs and scopes changes to the guild", () => {
  const { ticketPanels } = repos;
  const panel = ticketPanels.create({
    guild_id: "g", channel_id: "c", message_id: "m", title: "Support",
    description: "Choose a type", layout: "buttons", type_ids: [3, 1],
  });
  expect(ticketPanels.get("g", panel.id)?.type_ids).toEqual([3, 1]);
  expect(ticketPanels.get("other", panel.id)).toBeUndefined();
  const updated = { ...panel, layout: "select" as const, type_ids: [1] };
  expect(ticketPanels.update({ ...updated, guild_id: "other" })).toBe(false);
  expect(ticketPanels.update(updated)).toBe(true);
  expect(ticketPanels.list("g")).toEqual([updated]);
  expect(ticketPanels.remove("other", panel.id)).toBe(false);
  expect(ticketPanels.remove("g", panel.id)).toBe(true);
  expect(ticketPanels.list("g")).toEqual([]);
});

it("rejects expired sessions before cleanup and retains active sessions", () => {
  const { webSessions } = repos;
  const session = {
    token: "active", user_id: "u", username: "user", avatar: null, expires_at: 101,
    guilds: [{ id: "g", name: "Guild", icon: null, permissions: "32" }],
  };
  webSessions.upsert(session);
  webSessions.upsert({ ...session, token: "expired", expires_at: 100 });
  expect(webSessions.get("expired", 100)).toBeUndefined();
  expect(webSessions.cleanupExpired(100)).toBe(1);
  expect(webSessions.cleanupExpired(100)).toBe(0);
  expect(webSessions.get("active", 100)).toEqual(session);
  webSessions.upsert({ ...session, expires_at: 200 });
  expect(webSessions.get("active", 150)?.expires_at).toBe(200);
  expect(webSessions.remove("active")).toBe(true);
  expect(webSessions.get("active", 150)).toBeUndefined();
});
