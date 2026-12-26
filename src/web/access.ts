import type Database from "better-sqlite3";
import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";

type Capability = "work" | "archive" | "reporting";
type Grant = Record<Capability | "deleted", number> & { role_id: string };
type ScopeRow = { id: number; channel_id: string; status: string; channel_deleted: number; staff: string | null };

export function dashboardAccess(db: Database.Database, approved: (guild: string) => boolean = () => true) {
  const list = db.prepare<[string], Grant>(
    "SELECT role_id,work,archive,reporting,deleted FROM dashboard_grants WHERE guild_id=? ORDER BY role_id");
  const save = db.prepare(`INSERT INTO dashboard_grants(guild_id,role_id,work,archive,reporting,deleted)
    VALUES(?,?,?,?,?,?) ON CONFLICT(guild_id,role_id) DO UPDATE SET work=excluded.work,
    archive=excluded.archive,reporting=excluded.reporting,deleted=excluded.deleted`);
  const remove = db.prepare("DELETE FROM dashboard_grants WHERE guild_id=? AND role_id=?");
  const query = `SELECT t.id,t.channel_id,t.status,t.channel_deleted,coalesce(tt.staff_role_id,g.staff_role_id) AS staff
    FROM tickets t LEFT JOIN ticket_types tt ON tt.guild_id=t.guild_id AND tt.id=t.ticket_type_id
    LEFT JOIN guild_settings g ON g.guild_id=t.guild_id
    WHERE t.guild_id=? AND t.type_removed=0 AND (t.ticket_type_id IS NULL OR tt.id IS NOT NULL)`;
  const one = db.prepare<[string, number], ScopeRow>(query + " AND t.id=?");
  const rows = db.prepare<[string, string, string], ScopeRow>(query + " AND t.status IN (?,?)");
  function resolve(guild: Guild, member: GuildMember) {
    const active = approved(guild.id);
    const configure = active && member.permissions.has(PermissionFlagsBits.ManageGuild);
    const grants = new Map((active ? list.all(guild.id) : []).filter(g =>
      g.role_id !== guild.id && member.roles?.cache.has(g.role_id)).map(g => [g.role_id, g]));
    const has = (key: Capability) => configure || [...grants.values()].some(g => g[key] === 1);
    const capabilities = { configure, work: has("work"), archive: has("archive"), reporting: has("reporting") };
    function visible(row: ScopeRow, key: Capability) {
      const grant = row.staff && grants.get(row.staff);
      if (!grant || !grant[key]) return false;
      const channel = guild.channels.cache.get(row.channel_id);
      if (!channel) return row.status === "closed" && !!row.channel_deleted && !!grant.deleted;
      return channel.type === ChannelType.GuildText && channel.permissionsFor(member)?.has(
        [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) === true;
    }
    function allows(id: number, key: Capability) {
      if (configure) return true;
      const row = one.get(guild.id, id);
      return !!row && visible(row, key);
    }
    function scope(key: Capability, liveOnly = false) {
      if (configure) return null;
      const includeOpen = key !== "archive";
      const includeClosed = key !== "work" && !liveOnly;
      const tickets = rows.all(guild.id, includeOpen ? "open" : "", includeClosed ? "closed" : "");
      return JSON.stringify(tickets.filter(row => visible(row, key)).map(row => row.id));
    }
    return { capabilities, allows, scope };
  }
  return { list, save, remove, resolve };
}

export type Access = ReturnType<ReturnType<typeof dashboardAccess>["resolve"]>;

// Only these method/path combinations can bypass the configuration requirement.
export function permitted(access: Access, method: string, path: string) {
  const { configure, work, archive, reporting } = access.capabilities;
  if (configure) return true;
  if (method === "GET" || method === "HEAD") {
    if (path === "analytics") return reporting;
    if (/^tickets\/closed(?:\/\d+\/history)?$/.test(path)) return archive;
    return work && (path === "macros" || /^tickets\/(open|staff|\d+\/(messages|stream))$/.test(path));
  }
  if (method === "POST") return work && /^tickets\/(bulk|\d+\/[a-z-]+)$/.test(path);
  return work && method === "PATCH" && /^tickets\/\d+\/(notes|messages)\/\d+$/.test(path);
}
