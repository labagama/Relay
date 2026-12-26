import type Database from "better-sqlite3";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { archivedBodies } from "./transcript.js";

export function indexTranscript(db: Database.Database, id: number, token: string, bodies: string[] | null) {
  db.transaction(() => {
    // File reads may race removal or replacement. Never write into a different archive.
    const changed = db.prepare(`UPDATE transcript_index SET state=?, checked_at=unixepoch()
      WHERE ticket_id=? AND EXISTS (SELECT 1 FROM tickets WHERE id=? AND transcript_token=? AND status='closed')`)
      .run(bodies ? "indexed" : "skipped", id, id, token);
    if (!changed.changes) return;
    if (bodies) {
      const body = bodies.join("\n").replace(/[a-f0-9]{32}/gi, " ").replaceAll("\0", " ");
      db.prepare("INSERT OR REPLACE INTO transcript_search(rowid,body) VALUES(?,?)").run(id, body);
    } else db.prepare("DELETE FROM transcript_search WHERE rowid=?").run(id);
  })();
}

export function searchCoverage(db: Database.Database, guild: string) {
  return db.prepare<[string], {indexed: number; pending: number; skipped: number}>(`
    SELECT count(*) FILTER(WHERE state='indexed') AS "indexed", count(*) FILTER(WHERE state='pending') pending,
      count(*) FILTER(WHERE state='skipped') skipped
    FROM tickets t JOIN transcript_index i ON i.ticket_id=t.id WHERE t.guild_id=? AND t.status='closed'`).get(guild)!;
}

export async function backfillBatch(db: Database.Database, dataDir: string, limit = 10) {
  // Pending rows sort first. Recheck older files for removal and retry skipped files hourly.
  const rows = db.prepare<[number], {id: number; token: string; state: string}>(`
    SELECT t.id,t.transcript_token token,i.state FROM transcript_index i JOIN tickets t ON t.id=i.ticket_id
    WHERE i.checked_at <= unixepoch()-3600 ORDER BY i.checked_at,i.ticket_id LIMIT ?`).all(limit);
  for (const { id, token, state } of rows) {
    let bodies: string[] | null = null;
    if (/^[a-f0-9]{32}$/.test(token)) {
      const path = join(dataDir, "transcripts", token + ".html");
      const file = await lstat(path).catch(() => null);
      if (file?.isFile()) {
        if (state === "indexed") {
          db.prepare("UPDATE transcript_index SET checked_at=unixepoch() WHERE ticket_id=? AND state='indexed'").run(id);
          continue;
        }
        try {
          const bytes = await readFile(path);
          bodies = archivedBodies(new TextDecoder("utf8", { fatal: true }).decode(bytes), id);
        } catch { /* Missing or unreadable archives stay available by metadata. */ }
      }
    }
    indexTranscript(db, id, token, bodies);
  }
  return rows.length;
}

export async function maintainSearch(db: Database.Database, dataDir: string, signal: AbortSignal) {
  while (!signal.aborted) {
    let busy = false;
    try {
      busy = (await backfillBatch(db, dataDir)) > 0;
    } catch {
      console.warn("Transcript indexing failed. Retrying in one minute.");
    }
    await delay(busy ? 100 : 60000, undefined, { signal }).catch(() => {});
  }
}
