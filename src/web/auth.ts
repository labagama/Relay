import { randomBytes } from "node:crypto";
import { type Access, type dashboardAccess, permitted } from "./access.js";
import { type Client, type Guild, type GuildMember, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, getSignedCookie, setCookie, setSignedCookie } from "hono/cookie";
import type { WebSession, sessionRepository } from "../db/sessions.js";

export type WebEnv = { Variables: { session: WebSession; guild: Guild; member: GuildMember; access: Access } };
export interface WebConfig {
  dataDir: string;
  clientId: string;
  clientSecret?: string;
  publicUrl?: string;
  sessionSecret: string;
  ownerIds?: readonly string[];
}

const discord = "https://discord.com/api/v10";
// Everything tickets, panels, self-roles, monitors and forum automation need, without Administrator.
const invitePermissions = new PermissionsBitField(["ViewChannel", "SendMessages", "SendMessagesInThreads", "EmbedLinks",
  "AttachFiles", "ReadMessageHistory", "AddReactions", "ManageMessages", "ManageThreads", "ManageChannels", "ManageRoles",
]).bitfield.toString();
const ttl = 7 * 86400;
const randomToken = () => randomBytes(32).toString("hex");
type AdminGuild = WebSession["guilds"][number];

function isAdmin({ permissions }: AdminGuild) {
  return /^\d+$/.test(permissions) && (BigInt(permissions) & 0x28n) !== 0n;
}

async function discordJson<T>(path: string, options: RequestInit): Promise<T> {
  const response = await fetch(discord + path, { ...options, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("Discord OAuth request failed");
  return await response.json() as T;
}

// A page load issues several requests at once. Share only a lookup in progress,
// never a permission decision from an earlier request or the seven-day session.
const memberLookups = new WeakMap<Guild, Map<string, Promise<GuildMember>>>();
export async function currentMember(guild: Guild, session: WebSession) {
  if (guild.available === false) return;
  const pending = memberLookups.get(guild) ?? new Map<string, Promise<GuildMember>>();
  memberLookups.set(guild, pending);
  const user = session.user_id;
  let lookup = pending.get(user);
  if (!lookup) {
    lookup = guild.members.fetch({ user, force: true }).finally(() => pending.delete(user));
    pending.set(user, lookup);
  }
  return lookup.catch(() => null);
}

function requireGuildAccess(client: Client, sessions: ReturnType<typeof sessionRepository>,
  policy: ReturnType<typeof dashboardAccess>): MiddlewareHandler<WebEnv> {
  return async (c, next) => {
    const id = c.req.param("guildId");
    const guild = id && client.guilds.cache.get(id);
    const member = guild && await currentMember(guild, c.var.session);
    if (!sessions.isActive(c.var.session.token)) return c.json({ error: "Login required" }, 401);
    if (!guild || !member || client.guilds.cache.get(guild.id) !== guild) {
      return c.json({ error: "Guild access denied" }, 403);
    }
    const access = policy.resolve(guild, member);
    const prefix = `/api/guilds/${guild.id}/`;
    if (!c.req.path.startsWith(prefix) || !permitted(access, c.req.method, c.req.path.slice(prefix.length)))
      return c.json({ error: "Guild access denied" }, 403);
    c.set("access", access);
    c.set("guild", guild);
    c.set("member", member);
    await next();
  };
}

export async function readSession(c: Context<WebEnv>, sessions: ReturnType<typeof sessionRepository>, secret: string) {
  const token = await getSignedCookie(c, secret, "relay_session");
  return token ? sessions.get(token) : undefined;
}

export function registerAuth(app: Hono<WebEnv>, client: Client, sessions: ReturnType<typeof sessionRepository>,
  { publicUrl, clientId, clientSecret, sessionSecret, ownerIds = [] }: WebConfig, policy: ReturnType<typeof dashboardAccess>, approved: (guild: string) => boolean) {
  const cookie = { path: "/", httpOnly: true, sameSite: "Lax", secure: !!publicUrl?.startsWith("https://") } as const;
  const redirect_uri = publicUrl + "/auth/callback";
  const authorize = "https://discord.com/oauth2/authorize?";
  const inviteUrl = authorize + new URLSearchParams({
    client_id: clientId, scope: "bot applications.commands", permissions: invitePermissions,
  });

  app.get("/auth/login", c => {
    if (!publicUrl || !clientSecret) return c.json({ error: "Login disabled" }, 503);
    const state = randomToken() + (c.req.query("next") === "admin" ? ".admin" : "");
    setCookie(c, "relay_state", state, { ...cookie, maxAge: 600 });
    return c.redirect(authorize + new URLSearchParams({
      client_id: clientId, response_type: "code", scope: "identify guilds", redirect_uri, state,
    }));
  });

  app.get("/auth/callback", async c => {
    if (!publicUrl || !clientSecret) return c.json({ error: "Login disabled" }, 503);
    const { state, code } = c.req.query();
    const expected = getCookie(c, "relay_state");
    deleteCookie(c, "relay_state", cookie);
    if (!code || !state || state !== expected) return c.json({ error: "Invalid login request" }, 400);

    type User = { id: string; username: string; avatar: string | null };
    let user: User, guilds: AdminGuild[];
    try {
      const result = await discordJson<{ access_token: string }>("/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code, redirect_uri,
        }),
      });
      const headers = { Authorization: "Bearer " + result.access_token };
      [user, guilds] = await Promise.all([
        discordJson<User>("/users/@me", { headers }),
        discordJson<AdminGuild[]>("/users/@me/guilds", { headers }),
      ]);
    } catch {
      return c.json({ error: "Discord login failed" }, 502);
    }
    const token = randomToken();
    sessions.cleanupExpired();
    sessions.upsert({
      token, user_id: user.id, username: user.username, avatar: user.avatar,
      guilds: guilds.filter(isAdmin).map(({ id, name, icon, permissions }) => ({ id, name, icon, permissions })),
      expires_at: Math.floor(Date.now() / 1000) + ttl,
    });
    await setSignedCookie(c, "relay_session", token, sessionSecret, { ...cookie, maxAge: ttl });
    return c.redirect(state.endsWith(".admin") ? "/admin" : "/");
  });

  app.post("/auth/logout", async c => {
    const token = await getSignedCookie(c, sessionSecret, "relay_session");
    if (token) sessions.remove(token);
    deleteCookie(c, "relay_session", cookie);
    return c.json({ ok: true });
  });

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const session = await readSession(c, sessions, sessionSecret);
    if (!session) return c.json({ error: "Login required" }, 401);
    c.set("session", session);
    await next();
  });

  app.get("/api/me", async c => {
    c.header("Cache-Control", "private, no-store");
    const session = c.var.session;
    const { user_id, username, avatar } = session;
    // The OAuth guild list becomes stale after promotions, joins and removals.
    // Bound concurrent Discord lookups even on larger installations.
    const snapshot = new Map(client.guilds.cache);
    const candidates = [...snapshot.values()];
    const pending: string[] = [];
    const guilds: (AdminGuild & { capabilities: Access["capabilities"] })[] = [];
    for (let i = 0; i < candidates.length; i += 5) {
      const batch = candidates.slice(i, i + 5);
      const members = await Promise.all(batch.map(guild => currentMember(guild, session)));
      if (!sessions.isActive(session.token)) return c.json({ error: "Login required" }, 401);
      batch.forEach((guild, index) => {
        const member = members[index];
        if (member) {
          const { capabilities } = policy.resolve(guild, member);
          if (!Object.values(capabilities).some(Boolean)) {
            if (!approved(guild.id) && member.permissions.has(PermissionFlagsBits.ManageGuild)) pending.push(guild.name);
            return;
          }
          guilds.push({ capabilities, id: guild.id, name: guild.name, icon: guild.icon, permissions: member.permissions.bitfield.toString() });
        }
      });
    }
    return c.json({
      user: { id: user_id, username, avatar }, inviteUrl, owner: ownerIds.includes(user_id), pending,
      guilds: guilds.filter(g => client.guilds.cache.get(g.id) === snapshot.get(g.id)),
    });
  });
  app.use("/api/guilds/:guildId/*", requireGuildAccess(client, sessions, policy));
}
