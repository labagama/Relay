import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export function openDatabase(dataDir: string) {
  const memory = dataDir === ":memory:";
  if (!memory) mkdirSync(join(dataDir, "transcripts"), { recursive: true });
  const db = new Database(memory ? dataDir : join(dataDir, "relay.db"));
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export const seedDefaultType = `
  INSERT INTO ticket_types (guild_id, name, slug)
  SELECT guild_id, 'General Support', 'general-support' FROM guild_settings AS settings
  WHERE ticket_category_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM ticket_types WHERE guild_id = settings.guild_id)
`;

export function migrate(db: Database.Database) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id TEXT PRIMARY KEY NOT NULL,
        ticket_category_id TEXT,
        ticket_log_channel_id TEXT,
        staff_role_id TEXT
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL UNIQUE,
        opener_id TEXT NOT NULL,
        claimed_by TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        closed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS status_monitors (
        guild_id TEXT PRIMARY KEY NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        server_address TEXT NOT NULL,
        display_name TEXT,
        last_payload_hash TEXT
      );

      CREATE TABLE IF NOT EXISTS ticket_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        description TEXT,
        emoji TEXT,
        button_style TEXT NOT NULL DEFAULT 'Primary'
          CHECK (button_style IN ('Primary', 'Secondary', 'Success', 'Danger')),
        category_id TEXT,
        staff_role_id TEXT,
        welcome_message TEXT,
        allow_opener_close INTEGER NOT NULL DEFAULT 1,
        form_questions_json TEXT NOT NULL DEFAULT '[]',
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS types_by_guild ON ticket_types(guild_id, sort_order);

      CREATE TABLE IF NOT EXISTS self_role_settings (
        guild_id TEXT PRIMARY KEY NOT NULL,
        cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds BETWEEN 0 AND 3600)
      );
      CREATE TABLE IF NOT EXISTS self_role_changes (
        guild_id TEXT NOT NULL, user_id TEXT NOT NULL, role_id TEXT NOT NULL,
        changed_ms INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id, role_id)
      );
      CREATE INDEX IF NOT EXISTS self_role_time ON self_role_changes(changed_ms);
      CREATE TABLE IF NOT EXISTS self_role_panels (
        message_id TEXT PRIMARY KEY NOT NULL, guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL, payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ticket_panels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        layout TEXT NOT NULL CHECK (layout IN ('buttons', 'select')),
        type_ids_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        token TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        avatar TEXT,
        guilds_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_expiry ON web_sessions(expires_at);
    `);

    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='servers'").get()) {
      // Servers that already use Relay stay approved when it starts asking.
      db.exec(`CREATE TABLE servers (guild_id TEXT PRIMARY KEY NOT NULL, approved INTEGER NOT NULL CHECK (approved IN (0,1)));
        INSERT INTO servers SELECT guild_id, 1 FROM guild_settings UNION SELECT guild_id, 1 FROM tickets;`);
    }

    const columns = db.prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?)");
    if (!columns.all("ticket_panels").some(c => c.name === "appearance_json")) {
      db.exec("ALTER TABLE ticket_panels ADD COLUMN appearance_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!columns.all("guild_settings").some(c => c.name === "dm_transcript_to_opener")) {
      db.exec("ALTER TABLE guild_settings ADD COLUMN dm_transcript_to_opener INTEGER NOT NULL DEFAULT 0");
      db.exec(seedDefaultType);
    }
    const settings = new Set(columns.all("guild_settings").map(c => c.name));
    for (const name of ["sla_alert_minutes", "inactivity_warn_hours", "inactivity_close_hours"]) {
      if (!settings.has(name)) db.exec(`ALTER TABLE guild_settings ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    }
    const existing = new Set(columns.all("tickets").map(c => c.name));
    for (const [name, definition] of Object.entries({
      priority: "TEXT NOT NULL DEFAULT 'Normal' CHECK(priority IN ('Low','Normal','High','Urgent'))",
      owner_version: "INTEGER NOT NULL DEFAULT 0",
      owner_sync_pending: "INTEGER NOT NULL DEFAULT 0",
      first_responder_id: "TEXT",
      sla_target_minutes: "INTEGER",
      first_response_at: "TEXT",
      last_message_at: "TEXT",
      last_opener_message_at: "TEXT",
      last_staff_message_at: "TEXT",
      sla_alerted_at: "TEXT",
      inactivity_warned_at: "TEXT",
      channel_deleted: "INTEGER NOT NULL DEFAULT 0",
      type_removed: "INTEGER NOT NULL DEFAULT 0",
      channel_delete_at: "INTEGER",
      ticket_type_id: "INTEGER REFERENCES ticket_types(id) ON DELETE SET NULL",
      transcript_token: "TEXT",
      close_reason: "TEXT",
      closed_by: "TEXT",
      form_answers_json: "TEXT NOT NULL DEFAULT '[]'",
    })) {
      if (!existing.has(name)) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_grants (
        guild_id TEXT NOT NULL, role_id TEXT NOT NULL,
        work INTEGER NOT NULL, archive INTEGER NOT NULL, reporting INTEGER NOT NULL, deleted INTEGER NOT NULL,
        PRIMARY KEY(guild_id,role_id)
      );
      CREATE TRIGGER IF NOT EXISTS mark_removed_type BEFORE DELETE ON ticket_types BEGIN
        UPDATE tickets SET type_removed=1 WHERE guild_id=OLD.guild_id AND ticket_type_id=OLD.id;
      END;
      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search USING fts5(body);
      CREATE TABLE IF NOT EXISTS transcript_index (
        ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
        state TEXT NOT NULL DEFAULT 'pending', checked_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS transcript_work ON transcript_index(checked_at,ticket_id);
      CREATE TRIGGER IF NOT EXISTS transcript_removed AFTER DELETE ON transcript_index BEGIN
        DELETE FROM transcript_search WHERE rowid=OLD.ticket_id;
      END;
      CREATE TRIGGER IF NOT EXISTS transcript_added AFTER INSERT ON tickets
      WHEN NEW.status='closed' AND NEW.transcript_token IS NOT NULL BEGIN
        INSERT INTO transcript_index(ticket_id) VALUES(NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS transcript_changed AFTER UPDATE OF transcript_token,status,guild_id ON tickets
      WHEN OLD.transcript_token IS NOT NEW.transcript_token OR OLD.status<>NEW.status OR OLD.guild_id<>NEW.guild_id BEGIN
        DELETE FROM transcript_index WHERE ticket_id=OLD.id;
        INSERT INTO transcript_index(ticket_id) SELECT NEW.id
          WHERE NEW.status='closed' AND NEW.transcript_token IS NOT NULL;
      END;
      INSERT OR IGNORE INTO transcript_index(ticket_id)
        SELECT id FROM tickets WHERE status='closed' AND transcript_token IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tickets_by_creation ON tickets(guild_id,created_at);
      CREATE INDEX IF NOT EXISTS tickets_by_opener ON tickets(guild_id, opener_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS closed_by_date ON tickets(guild_id,closed_at DESC,id DESC) WHERE status='closed';
      CREATE INDEX IF NOT EXISTS closed_by_opener ON tickets(guild_id,opener_id,closed_at DESC,id DESC) WHERE status='closed';
      CREATE INDEX IF NOT EXISTS open_ticket_guild ON tickets(guild_id) WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS pending_ticket_deletions ON tickets(channel_delete_at) WHERE channel_delete_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS ticket_ownership_events (
        guild_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        version INTEGER NOT NULL, actor_id TEXT NOT NULL, previous_owner TEXT, new_owner TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
        PRIMARY KEY (guild_id, ticket_id, version)
      );
      CREATE TABLE IF NOT EXISTS ticket_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        guild_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
        content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS notes_by_ticket ON ticket_notes(guild_id,ticket_id,id);
      CREATE TABLE IF NOT EXISTS ticket_mentions (
        guild_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        note_id INTEGER NOT NULL REFERENCES ticket_notes(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL, read_at TEXT, PRIMARY KEY(guild_id,ticket_id,note_id,user_id)
      );
      CREATE INDEX IF NOT EXISTS unread_mentions ON ticket_mentions(guild_id,user_id,ticket_id) WHERE read_at IS NULL;
      CREATE TABLE IF NOT EXISTS ticket_tags (
        guild_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 32),
        PRIMARY KEY(guild_id,key)
      );
      CREATE TABLE IF NOT EXISTS ticket_tag_links (
        guild_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        key TEXT NOT NULL, PRIMARY KEY(guild_id,ticket_id,key),
        FOREIGN KEY(guild_id,key) REFERENCES ticket_tags(guild_id,key)
      );
      CREATE TABLE IF NOT EXISTS ticket_metadata_events (
        id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, ticket_id INTEGER NOT NULL REFERENCES tickets(id),
        actor_id TEXT NOT NULL, content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
      );
      CREATE INDEX IF NOT EXISTS metadata_history ON ticket_metadata_events(guild_id,ticket_id,id);
      CREATE TABLE IF NOT EXISTS ticket_macros (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
        created_by TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(guild_id, name)
      );
      CREATE TABLE IF NOT EXISTS forum_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL, channel_id TEXT NOT NULL UNIQUE,
        auto_reactions_json TEXT NOT NULL DEFAULT '[]',
        restrict_starter_reactions INTEGER NOT NULL DEFAULT 0,
        resolution_buttons_json TEXT NOT NULL DEFAULT '[]',
        upvote_emoji TEXT, upvote_threshold INTEGER NOT NULL DEFAULT 0,
        upvote_tag_id TEXT, upvote_forward_channel_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS forum_triggered_posts (
        thread_id TEXT PRIMARY KEY NOT NULL, guild_id TEXT NOT NULL,
        triggered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS forum_resolution_links (
        thread_id TEXT NOT NULL, channel_id TEXT NOT NULL,
        PRIMARY KEY (thread_id, channel_id)
      );
      CREATE TABLE IF NOT EXISTS monitors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('http','minecraft')),
        name TEXT NOT NULL, target TEXT NOT NULL, channel_id TEXT NOT NULL,
        message_id TEXT, alert_channel_id TEXT, expected_status INTEGER NOT NULL DEFAULT 200,
        last_status TEXT NOT NULL DEFAULT 'unknown' CHECK(last_status IN ('up','down','unknown')),
        last_latency_ms INTEGER, last_payload_hash TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS monitor_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        is_up INTEGER NOT NULL, latency_ms INTEGER, status_code INTEGER,
        checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS checks_by_monitor ON monitor_checks(monitor_id, checked_at);
      -- Remember imports even after the last monitor is deleted.
      CREATE TABLE IF NOT EXISTS migrated_status_guilds (guild_id TEXT PRIMARY KEY NOT NULL);
      INSERT INTO monitors (guild_id, type, name, target, channel_id, message_id, last_payload_hash)
        SELECT guild_id, 'minecraft', COALESCE(display_name, server_address), server_address,
               channel_id, message_id, last_payload_hash FROM status_monitors AS legacy
        WHERE NOT EXISTS (SELECT 1 FROM monitors WHERE guild_id = legacy.guild_id)
          AND NOT EXISTS (SELECT 1 FROM migrated_status_guilds WHERE guild_id = legacy.guild_id);
      INSERT OR IGNORE INTO migrated_status_guilds SELECT guild_id FROM status_monitors;
    `);
    if (!columns.all("ticket_notes").some(c => c.name === "dashboard_only")) {
      db.exec("ALTER TABLE ticket_notes ADD COLUMN dashboard_only INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.all("ticket_notes").some(c => c.name === "updated_at")) {
      db.exec("ALTER TABLE ticket_notes ADD COLUMN updated_at TEXT NULL");
    }
    if (!columns.all("monitors").some(c => c.name === "offline_streak")) {
      db.exec("ALTER TABLE monitors ADD COLUMN offline_streak INTEGER NOT NULL DEFAULT 0");
    }
  }).immediate();
}
