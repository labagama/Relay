import type Database from "better-sqlite3";

export interface TicketNote {
  id: number;
  guild_id: string;
  ticket_id: number;
  author_id: string;
  author_name: string;
  content: string;
  created_at: string;
  updated_at: string | null;
  dashboard_only: number;
}

export interface TicketMacro {
  id: number;
  guild_id: string;
  name: string;
  content: string;
  created_by: string;
  updated_at: string;
}

export interface ForumRule {
  id: number;
  guild_id: string;
  channel_id: string;
  auto_reactions_json: string;
  restrict_starter_reactions: 0 | 1;
  resolution_buttons_json: string;
  upvote_emoji: string | null;
  upvote_threshold: number;
  upvote_tag_id: string | null;
  upvote_forward_channel_id: string | null;
  enabled: 0 | 1;
}

export interface Monitor {
  id: number;
  guild_id: string;
  type: "http" | "minecraft";
  name: string;
  target: string;
  channel_id: string;
  message_id: string | null;
  alert_channel_id: string | null;
  expected_status: number;
  offline_streak: number;
  last_status: "up" | "down" | "unknown";
  last_latency_ms: number | null;
  last_payload_hash: string | null;
  updated_at: string;
}

export interface MonitorCheck {
  id: number;
  monitor_id: number;
  is_up: 0 | 1;
  latency_ms: number | null;
  status_code: number | null;
  checked_at: string;
}

export function v3Repositories(db: Database.Database) {
  function collection<Row>(table: "ticket_macros" | "forum_rules" | "monitors") {
    const list = db.prepare<[string], Row>(`SELECT * FROM ${table} WHERE guild_id = ? ORDER BY id`);
    const remove = db.prepare<[string, number]>(`DELETE FROM ${table} WHERE guild_id = ? AND id = ?`);
    return {
      list: (guild: string) => list.all(guild),
      remove: (guild: string, id: number) => remove.run(guild, id).changes === 1,
    };
  }
  const note = db.prepare<Omit<TicketNote, "id" | "created_at" | "updated_at">, TicketNote>(`
    INSERT INTO ticket_notes (guild_id,ticket_id,author_id,author_name,content,dashboard_only,created_at)
    SELECT guild_id,id,@author_id,@author_name,@content,@dashboard_only,strftime('%Y-%m-%d %H:%M:%f','now') FROM tickets
    WHERE guild_id=@guild_id AND id=@ticket_id RETURNING *
  `);
  const mention = db.prepare("INSERT INTO ticket_mentions(guild_id,ticket_id,note_id,user_id) VALUES (?,?,?,?)");
  const addNote = db.transaction((data: Omit<Parameters<typeof note.get>[0], "dashboard_only">,
    mentions: string[] = [], handover = false) => {
    const row = note.get({ ...data, dashboard_only: Number(handover || mentions.length > 0) });
    if (row) for (const user of mentions) mention.run(row.guild_id, row.ticket_id, row.id, user);
    return row;
  });
  const updateNote = db.prepare<[string, number, string, number], TicketNote>(`
    UPDATE ticket_notes SET content=?, updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND guild_id=? AND ticket_id=? RETURNING *
  `);
  const notes = db.prepare<[string, number], TicketNote>(
    "SELECT * FROM ticket_notes WHERE guild_id=? AND ticket_id=? ORDER BY id");
  const macro = db.prepare<Omit<TicketMacro, "id" | "updated_at">, TicketMacro>(`
    INSERT INTO ticket_macros (guild_id,name,content,created_by) VALUES (@guild_id,@name,@content,@created_by)
    ON CONFLICT(guild_id,name) DO UPDATE SET content=excluded.content, updated_at=CURRENT_TIMESTAMP RETURNING *
  `);
  const rule = db.prepare<Omit<ForumRule, "id">, ForumRule>(`
    INSERT INTO forum_rules (guild_id,channel_id,auto_reactions_json,restrict_starter_reactions,
      resolution_buttons_json,upvote_emoji,upvote_threshold,upvote_tag_id,upvote_forward_channel_id,enabled)
    VALUES (@guild_id,@channel_id,@auto_reactions_json,@restrict_starter_reactions,
      @resolution_buttons_json,@upvote_emoji,@upvote_threshold,@upvote_tag_id,@upvote_forward_channel_id,@enabled)
    ON CONFLICT(channel_id) DO UPDATE SET auto_reactions_json=excluded.auto_reactions_json,
      restrict_starter_reactions=excluded.restrict_starter_reactions,
      resolution_buttons_json=excluded.resolution_buttons_json, upvote_emoji=excluded.upvote_emoji,
      upvote_threshold=excluded.upvote_threshold, upvote_tag_id=excluded.upvote_tag_id,
      upvote_forward_channel_id=excluded.upvote_forward_channel_id, enabled=excluded.enabled
    WHERE guild_id=excluded.guild_id RETURNING *
  `);
  const claimLink = db.prepare<[string, string]>(
    "INSERT OR IGNORE INTO forum_resolution_links (thread_id,channel_id) VALUES (?,?)");
  const releaseLink = db.prepare<[string, string]>(
    "DELETE FROM forum_resolution_links WHERE thread_id=? AND channel_id=?");
  const trigger = db.prepare<[string, string]>(
    "INSERT OR IGNORE INTO forum_triggered_posts (guild_id,thread_id) VALUES (?,?)");
  const releaseTrigger = db.prepare<[string, string]>(
    "DELETE FROM forum_triggered_posts WHERE guild_id=? AND thread_id=?");
  const monitor = db.prepare<Omit<Monitor, "id" | "updated_at" | "offline_streak" | "last_status" | "last_latency_ms" | "last_payload_hash">, Monitor>(`
    INSERT INTO monitors (guild_id,type,name,target,channel_id,message_id,alert_channel_id,expected_status)
    VALUES (@guild_id,@type,@name,@target,@channel_id,@message_id,@alert_channel_id,@expected_status) RETURNING *
  `);
  const check = db.prepare<Omit<MonitorCheck, "id" | "checked_at">, MonitorCheck>(`
    INSERT INTO monitor_checks (monitor_id,is_up,latency_ms,status_code)
    VALUES (@monitor_id,@is_up,@latency_ms,@status_code) RETURNING *
  `);
  const allMonitors = db.prepare<[], Monitor>("SELECT * FROM monitors ORDER BY id");
  const exists = db.prepare<[number]>("SELECT 1 FROM monitors WHERE id=?");
  const uptime = db.prepare<[number], { percent: number | null }>(`
    SELECT round(avg(is_up)*100, 2) AS percent FROM monitor_checks
    WHERE monitor_id=? AND checked_at >= datetime('now','-24 hours')`);
  const prune = db.prepare("DELETE FROM monitor_checks WHERE checked_at < datetime('now','-7 days')");
  const update = db.prepare<[string, number | null, string, number], Monitor>(`
    UPDATE monitors SET offline_streak=0, last_status=?, last_latency_ms=?, updated_at=? WHERE id=? RETURNING *`);
  const pending = db.prepare<[number, string, number], Monitor>(`
    UPDATE monitors SET offline_streak=?, updated_at=? WHERE id=? RETURNING *`);
  const hash = db.prepare("UPDATE monitors SET last_payload_hash=? WHERE id=?");
  const record = db.transaction((result: Omit<MonitorCheck, "id" | "checked_at">) => {
    const at = new Date().toISOString().replace("T", " ").slice(0, -1);
    const row = update.get(result.is_up ? "up" : "down", result.latency_ms, at, result.monitor_id);
    if (row) check.get(result);
    return row;
  });
  const checks = db.prepare<[number], MonitorCheck>("SELECT * FROM monitor_checks WHERE monitor_id=? ORDER BY id");
  return {
    ticketNotes: {
      add: addNote,
      updateTicketNote: (noteId: number, guildId: string, ticketId: number, content: string) =>
        updateNote.get(content, noteId, guildId, ticketId),
      list: (guild: string, ticket: number) => notes.all(guild, ticket),
    },
    ticketMacros: { ...collection<TicketMacro>("ticket_macros"), upsert: macro.get.bind(macro) },
    forumRules: { ...collection<ForumRule>("forum_rules"), upsert: rule.get.bind(rule) },
    forumResolutionLinks: {
      claim: (thread: string, channel: string) => claimLink.run(thread, channel).changes === 1,
      release: (thread: string, channel: string) => releaseLink.run(thread, channel),
    },
    forumTriggeredPosts: {
      record: (guild: string, thread: string) => trigger.run(guild, thread).changes === 1,
      release: (guild: string, thread: string) => releaseTrigger.run(guild, thread),
    },
    uptimeMonitors: {
      ...collection<Monitor>("monitors"), create: monitor.get.bind(monitor),
      all: () => allMonitors.all(), record,
      pending: (id: number, streak: number) =>
        pending.get(streak, new Date().toISOString().replace("T", " ").slice(0, -1), id),
      exists: (id: number) => !!exists.get(id),
      setHash: (id: number, value: string) => hash.run(value, id),
      uptime: (id: number) => uptime.get(id)!.percent,
      prune: () => prune.run(),
    },
    monitorChecks: { add: check.get.bind(check), list: (id: number) => checks.all(id) },
  };
}
