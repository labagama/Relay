import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { migrate, openDatabase } from "../src/db/index.js";
import { createRepositories } from "../src/db/repositories.js";

it("upgrades existing settings and tickets without losing V2 data or resetting timers", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE guild_settings (guild_id TEXT PRIMARY KEY, ticket_category_id TEXT, ticket_log_channel_id TEXT,
      staff_role_id TEXT, dm_transcript_to_opener INTEGER DEFAULT 0);
    INSERT INTO guild_settings VALUES ('g','cat','log','role',1);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, guild_id TEXT, channel_id TEXT UNIQUE, opener_id TEXT,
      claimed_by TEXT, status TEXT, created_at INTEGER, closed_at INTEGER, ticket_type_id INTEGER,
      transcript_token TEXT, close_reason TEXT, closed_by TEXT, form_answers_json TEXT);
    INSERT INTO tickets VALUES (42,'g','c','u','s','closed',100,200,NULL,'token','fixed','s','[]');
    CREATE TABLE status_monitors (guild_id TEXT PRIMARY KEY, channel_id TEXT, message_id TEXT,
      server_address TEXT, display_name TEXT, last_payload_hash TEXT);
    INSERT INTO status_monitors VALUES ('g','status','msg','mc.example','Server','hash');
  `);
  migrate(db);
  const repo = createRepositories(db);
  const settings = repo.settings.get("g")!;
  expect(settings).toMatchObject({ dm_transcript_to_opener: 1, sla_alert_minutes: 0,
    inactivity_warn_hours: 0, inactivity_close_hours: 0 });
  repo.settings.upsert({ ...settings, sla_alert_minutes: 15 });
  migrate(db);
  expect(repo.settings.get("g")?.sla_alert_minutes).toBe(15);
  expect(repo.tickets.get("c")).toMatchObject({ id: 42, transcript_token: "token", close_reason: "fixed",
    created_at: 100, first_response_at: null, last_message_at: null, last_opener_message_at: null,
    last_staff_message_at: null, sla_alerted_at: null, inactivity_warned_at: null });
  const monitors = repo.uptimeMonitors.list("g");
  expect(monitors).toEqual([expect.objectContaining({ type: "minecraft", channel_id: "status", message_id: "msg",
    name: "Server", target: "mc.example", last_payload_hash: "hash", last_status: "unknown" })]);
  repo.uptimeMonitors.remove("g", monitors[0].id);
  migrate(db);
  expect(repo.uptimeMonitors.list("g")).toEqual([]);
  expect(repo.monitors.get("g")?.server_address).toBe("mc.example");
  db.close();
});

it("imports only empty guilds and cascades monitor checks", () => {
  const db = openDatabase(":memory:");
  const repo = createRepositories(db);
  const monitor = repo.uptimeMonitors.create({ guild_id: "g", name: "web", target: "https://example.org",
    type: "http", channel_id: "c", message_id: null, alert_channel_id: null, expected_status: 200 })!;
  for (const guild_id of ["g", "other"]) {
    repo.monitors.upsert({ guild_id, channel_id: "c", message_id: "m", server_address: "mc.example",
      display_name: null, last_payload_hash: null });
  }
  migrate(db);
  expect(repo.uptimeMonitors.list("g")).toEqual([monitor]);
  expect(repo.uptimeMonitors.list("other")[0].name).toBe("mc.example");
  repo.monitorChecks.add({ monitor_id: monitor.id, is_up: 1, latency_ms: 10, status_code: 200 });
  expect(repo.monitorChecks.list(monitor.id)).toHaveLength(1);
  repo.uptimeMonitors.remove("g", monitor.id);
  expect(repo.monitorChecks.list(monitor.id)).toEqual([]);
  db.close();
});

it("scopes notes and macros by guild and deduplicates forum triggers", () => {
  const db = openDatabase(":memory:");
  const repo = createRepositories(db);
  const { id } = repo.tickets.create("g", "c", "u");
  const note = { guild_id: "g", ticket_id: id, author_id: "s", author_name: "Staff", content: "private" };
  expect(repo.ticketNotes.add({ ...note, guild_id: "other" })).toBeUndefined();
  expect(repo.ticketNotes.add(note)).toMatchObject(note);
  expect(repo.ticketNotes.list("other", id)).toEqual([]);
  const macro = { guild_id: "g", name: "hi", content: "hey", created_by: "s" };
  repo.ticketMacros.upsert(macro);
  repo.ticketMacros.upsert({ ...macro, content: "hello" });
  expect(repo.ticketMacros.list("g")).toEqual([expect.objectContaining({ content: "hello" })]);
  expect(repo.forumTriggeredPosts.record("g", "post")).toBe(true);
  expect(repo.forumTriggeredPosts.record("g", "post")).toBe(false);
  db.close();
});
