import type Database from "better-sqlite3";

export interface WebSession {
  token: string;
  user_id: string;
  username: string;
  avatar: string | null;
  guilds: { id: string; name: string; icon: string | null; permissions: string }[];
  expires_at: number; // Unix seconds
}

type Row = Omit<WebSession, "guilds"> & { guilds_json: string };

export function sessionRepository(db: Database.Database) {
  const save = db.prepare<Row>(`
    INSERT INTO web_sessions (token, user_id, username, avatar, guilds_json, expires_at)
    VALUES (@token, @user_id, @username, @avatar, @guilds_json, @expires_at)
    ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, username = excluded.username,
      avatar = excluded.avatar, guilds_json = excluded.guilds_json, expires_at = excluded.expires_at
  `);
  const get = db.prepare<[string, number], Row>(
    "SELECT * FROM web_sessions WHERE token = ? AND expires_at > ?",
  );
  const active = db.prepare<[string, number]>("SELECT 1 FROM web_sessions WHERE token = ? AND expires_at > ?");
  const remove = db.prepare("DELETE FROM web_sessions WHERE token = ?");
  const cleanup = db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?");
  return {
    upsert: ({ guilds, ...session }: WebSession) =>
      save.run({ ...session, guilds_json: JSON.stringify(guilds) }),
    get(token: string, now = Math.floor(Date.now() / 1000)): WebSession | undefined {
      const row = get.get(token, now);
      if (!row) return undefined;
      const { guilds_json, ...session } = row;
      return { ...session, guilds: JSON.parse(guilds_json) };
    },
    isActive: (token: string, now = Math.floor(Date.now() / 1000)) => !!active.get(token, now),
    remove: (token: string) => remove.run(token).changes === 1,
    cleanupExpired: (now = Math.floor(Date.now() / 1000)) => cleanup.run(now).changes,
  };
}
