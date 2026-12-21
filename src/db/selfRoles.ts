import type Database from "better-sqlite3";

export function selfRoleRepository(db: Database.Database) {
  const setting = db.prepare<[string], { cooldown_seconds: number }>(
    "SELECT cooldown_seconds FROM self_role_settings WHERE guild_id = ?");
  const cooldown = (guild: string) => setting.get(guild)?.cooldown_seconds ?? 30;
  const last = db.prepare<[string, string, string], { changed_ms: number }>(
    "SELECT changed_ms FROM self_role_changes WHERE guild_id = ? AND user_id = ? AND role_id = ?");
  const record = db.prepare("INSERT OR REPLACE INTO self_role_changes VALUES (?, ?, ?, ?)");
  const prune = db.prepare("DELETE FROM self_role_changes WHERE changed_ms <= ?");
  // Only live Discord requests need a lock. Successful changes survive restarts.
  const pending = new Set<string>();
  return {
    cooldown,
    setCooldown(guild: string, seconds: number) {
      db.prepare("INSERT OR REPLACE INTO self_role_settings VALUES (?, ?)").run(guild, seconds);
    },
    savePanel(guild: string, channel: string, message: string, payload: unknown) {
      db.prepare("INSERT INTO self_role_panels (guild_id, channel_id, message_id, payload_json) VALUES (?, ?, ?, ?)")
        .run(guild, channel, message, JSON.stringify(payload));
    },
    async change(guild: string, user: string, role: string, apply: () => Promise<unknown>) {
      const key = [guild, user, role].join(":");
      if (pending.has(key)) return "This role is already being updated.";
      const previous = last.get(guild, user, role);
      if (previous) {
        const seconds = Math.ceil((previous.changed_ms + cooldown(guild) * 1000 - Date.now()) / 1000);
        if (seconds > 0) return `Please wait ${seconds}s before changing this role again.`;
      }
      pending.add(key);
      try {
        await apply();
        const now = Date.now();
        record.run(guild, user, role, now);
        prune.run(now - 3600_000);
      } finally {
        pending.delete(key);
      }
    },
  };
}
