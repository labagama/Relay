import type Database from "better-sqlite3";
import type { Ticket } from "./repositories.js";

type ClosedCase = Pick<Ticket, "id" | "opener_id" | "claimed_by" | "created_at" | "closed_at" |
  "closed_by" | "close_reason" | "transcript_token" | "ticket_type_id"> & { type_name: string | null; snippet?: string };

export function closedCases(db: Database.Database, guild: string, filters: {
  scope?: string | null; phrase?: string; search?: string; opener?: string; owner?: string; closer?: string; tag?: string; type?: string;
  from?: number; until?: number; page: number;
}) {
  const conditions = ["t.guild_id=?", "t.status='closed'"];
  const args: (string | number)[] = [guild];
  function add(condition: string, ...values: (string | number)[]) {
    conditions.push(condition);
    args.push(...values);
  }
  if (filters.scope) add("t.id IN (SELECT value FROM json_each(?))", filters.scope);
  if (filters.phrase) add("transcript_search MATCH ?", '"' + filters.phrase.replaceAll('"', '""') + '"');
  if (filters.search) add("(t.id=? OR t.opener_id=?)", filters.search, filters.search);
  if (filters.opener) add("t.opener_id=?", filters.opener);
  if (filters.owner) add("t.claimed_by=?", filters.owner);
  if (filters.closer) add("t.closed_by=?", filters.closer);
  if (filters.type === "missing") add("tt.id IS NULL");
  else if (filters.type) add("t.ticket_type_id=?", filters.type);
  if (filters.tag) add(`EXISTS (SELECT 1 FROM ticket_tag_links l
    WHERE l.guild_id=t.guild_id AND l.ticket_id=t.id AND l.key=?)`, filters.tag.toLowerCase());
  if (filters.from !== undefined) add("t.closed_at>=?", filters.from);
  if (filters.until !== undefined) add("t.closed_at<?", filters.until);
  const size = filters.opener ? 5 : 20;
  const rows = db.prepare<(string | number)[], ClosedCase>(`
    SELECT t.id,t.opener_id,t.claimed_by,t.created_at,t.closed_at,t.closed_by,t.close_reason,
      t.transcript_token,t.ticket_type_id,tt.name AS type_name
      ${filters.phrase ? ",snippet(transcript_search,0,'','','…',24) AS snippet" : ""}
    FROM tickets t
    ${filters.phrase ? "JOIN transcript_search ON transcript_search.rowid=t.id" : ""}
    LEFT JOIN ticket_types tt ON tt.guild_id=t.guild_id AND tt.id=t.ticket_type_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY t.closed_at DESC,t.id DESC LIMIT ? OFFSET ?`).all(...args, size + 1, (filters.page - 1) * size);
  return { tickets: rows.slice(0, size), hasNext: rows.length > size };
}
