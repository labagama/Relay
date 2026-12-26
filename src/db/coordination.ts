import type Database from "better-sqlite3";
import type { Ticket } from "./repositories.js";

export type MetadataChange = { priority: Ticket["priority"] } | { tag: string; remove: boolean };

export function coordination(db: Database.Database) {
  const priority = db.prepare("UPDATE tickets SET priority=? WHERE guild_id=? AND id=? AND status='open' AND priority<>?");
  const create = db.prepare("INSERT OR IGNORE INTO ticket_tags(guild_id,key,name) VALUES (?,?,?)");
  const find = db.prepare<[string, string], string>("SELECT name FROM ticket_tags WHERE guild_id=? AND key=?").pluck();
  const attach = db.prepare(`INSERT OR IGNORE INTO ticket_tag_links(guild_id,ticket_id,key)
    SELECT guild_id,id,? FROM tickets WHERE guild_id=? AND id=? AND status='open'`);
  const detach = db.prepare("DELETE FROM ticket_tag_links WHERE key=? AND guild_id=? AND ticket_id=?");
  const log = db.prepare("INSERT INTO ticket_metadata_events(guild_id,ticket_id,actor_id,content) VALUES (?,?,?,?)");
  const change = db.transaction((ticket: Ticket, actor: string, data: MetadataChange) => {
    const { guild_id: guild, id } = ticket;
    let content;
    if ("priority" in data) {
      if (!priority.run(data.priority, guild, id, data.priority).changes) return;
      content = `Priority changed from ${ticket.priority} to ${data.priority}`;
    } else {
      const key = data.tag.toLowerCase();
      if (!data.remove) create.run(guild, key, data.tag);
      if (!(data.remove ? detach : attach).run(key, guild, id).changes) return;
      content = `${data.remove ? "Removed" : "Added"} tag · ${find.get(guild, key)}`;
    }
    log.run(guild, id, actor, content);
  });
  const history = db.prepare<{ guild: string; ticket: number }, { id: string; actor_id: string; content: string; created_at: string }>(`
    SELECT 'metadata-' || id AS id, actor_id, content, created_at FROM ticket_metadata_events
    WHERE guild_id=@guild AND ticket_id=@ticket
    UNION ALL SELECT 'owner-' || version, actor_id,
      'Owner changed from ' || COALESCE(previous_owner,'Unassigned') || ' to ' || COALESCE(new_owner,'Unassigned'), created_at
    FROM ticket_ownership_events WHERE guild_id=@guild AND ticket_id=@ticket`);
  const recipients = db.prepare<[string, number], { note_id: number; user_id: string }>(
    "SELECT note_id,user_id FROM ticket_mentions WHERE guild_id=? AND ticket_id=?");
  const tags = db.prepare<[string], string>("SELECT name FROM ticket_tags WHERE guild_id=? ORDER BY key").pluck();
  const read = db.prepare(`UPDATE ticket_mentions SET read_at=CURRENT_TIMESTAMP
    WHERE guild_id=? AND ticket_id=? AND note_id=? AND user_id=? AND read_at IS NULL`);
  return { change, history, recipients, tags, read };
}
