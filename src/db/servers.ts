import type Database from "better-sqlite3";

// Without owners every server is allowed. With owners, new servers wait for approval.
export function serverRepository(db: Database.Database, ownerIds: readonly string[] = []) {
  const get = db.prepare<[string], number>("SELECT approved FROM servers WHERE guild_id=?").pluck();
  const join = db.prepare("INSERT OR IGNORE INTO servers(guild_id,approved) VALUES (?,?)");
  const set = db.prepare(`INSERT INTO servers(guild_id,approved) VALUES (?,?)
    ON CONFLICT(guild_id) DO UPDATE SET approved=excluded.approved`);
  const remove = db.prepare("DELETE FROM servers WHERE guild_id=?");
  return {
    approved: (guild: string) => !ownerIds.length || get.get(guild) === 1,
    join: (guild: string) => join.run(guild, ownerIds.length ? 0 : 1),
    set: (guild: string, approved: boolean) => set.run(guild, Number(approved)),
    remove: (guild: string) => remove.run(guild),
  };
}
