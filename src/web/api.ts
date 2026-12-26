import { ticketAnalytics } from "../db/analytics.js";
import { escapeHtml } from "../services/transcript.js";
import { indexTranscript, searchCoverage } from "../services/transcriptSearch.js";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { closedCases } from "../db/archive.js";
import { coordination, type MetadataChange } from "../db/coordination.js";
import { queueState, type QueueTicket } from "../services/ticketSla.js";
import { panelEmoji, resolveTicketEmoji, ticketShortcodes } from "../services/ticketEmoji.js";
import { renderMacro } from "../commands/macro.js";
import { normalizeEmoji, type Resolution } from "../services/forumAutomation.js";
import type { ForumRule, TicketMacro } from "../db/v3.js";
import type Database from "better-sqlite3";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, type Guild,
} from "discord.js";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Ticket } from "../db/repositories.js";
import { canOwn, closeTicket, TicketCloseError, isPrivateTicketLog, updateOwnership, type TicketStore } from "../interactions/tickets.js";
import { activeStreams, inboxBus, messageItem, noteItem, publish, staffHeader, type InboxEvent } from "../services/inboxBus.js";
import type { FormQuestion, TicketType } from "../db/ticketTypes.js";
import { canAssign } from "../interactions/roles.js";
import { panelEmbed, publishPanel } from "../services/panels.js";
import { InvalidTarget, publishMonitor } from "../services/monitorPoller.js";
import { dashboardAccess } from "./access.js";
import { currentMember, type WebEnv } from "./auth.js";

const ticketPermissions = ["ViewChannel", "SendMessages", "EmbedLinks", "AttachFiles", "ReadMessageHistory",
  "ManageChannels", "ManageRoles"] as const;

function invalid(message: string): never {
  throw new HTTPException(400, { res: Response.json({ error: message }, { status: 400 }) });
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function body(c: Context<WebEnv>) {
  const data = await c.req.json<unknown>().catch(() => null);
  if (!object(data)) invalid("Expected a JSON object");
  return data;
}

function required(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) invalid("Invalid text field");
  return value.trim();
}

function optional(value: unknown, limit: number) {
  return value == null || value === "" ? null : required(value, limit);
}

function panelAppearance(data: Record<string, unknown>, defaultColor: string) {
  return {
    color: data.color === undefined ? defaultColor : required(data.color, 7),
    footer: optional(data.footer, 2048) ?? undefined,
    thumbnail: optional(data.thumbnail, 2048) ?? undefined,
    image: optional(data.image, 2048) ?? undefined,
  };
}

function flag(value: unknown): 0 | 1 {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  invalid("Expected a boolean");
}

function questions(value: unknown): FormQuestion[] {
  if (!Array.isArray(value) || value.length > 5) invalid("Use at most five questions");
  return value.map(q => {
    if (!object(q)) invalid("Invalid question");
    const { placeholder, style, required: mandatory } = q;
    if (placeholder !== undefined && (typeof placeholder !== "string" || placeholder.length > 100))
      invalid("Invalid placeholder");
    if (style !== undefined && style !== "short" && style !== "paragraph") invalid("Invalid question style");
    if (mandatory !== undefined && typeof mandatory !== "boolean") invalid("Invalid required flag");
    return { label: required(q.label, 45), placeholder, style, required: mandatory };
  });
}

function textChannel(guild: Guild, id: unknown) {
  const channel = guild.channels.cache.get(required(id, 20));
  if (channel?.type !== ChannelType.GuildText) invalid("Choose a guild text channel");
  return channel;
}

function overrides(guild: Guild, category: unknown, staff: unknown) {
  const category_id = optional(category, 20);
  const staff_role_id = optional(staff, 20);
  if (category_id && guild.channels.cache.get(category_id)?.type !== ChannelType.GuildCategory)
    invalid("Unknown category");
  if (staff_role_id && (staff_role_id === guild.id || !guild.roles.cache.has(staff_role_id)))
    invalid("Unknown staff role");
  return { category_id, staff_role_id };
}

function ticketType(guild: Guild, data: Record<string, unknown>): Omit<TicketType, "id"> {
  const { button_style = "Primary", sort_order = 0, allow_opener_close = 1, form_questions = [] } = data;
  if (button_style !== "Primary" && button_style !== "Secondary" &&
      button_style !== "Success" && button_style !== "Danger") invalid("Invalid button style");
  if (typeof sort_order !== "number" || !Number.isSafeInteger(sort_order)) invalid("Invalid sort order");
  const name = required(data.name, 100);
  const slug = required(data.slug ?? name.toLowerCase().replace(/\s+/g, "-"), 80);
  if (!/^[a-z0-9_-]+$/.test(slug)) invalid("Invalid slug");
  return {
    guild_id: guild.id, name, slug, button_style, sort_order,
    description: optional(data.description, 4096), emoji: resolveTicketEmoji(optional(data.emoji, 100), name),
    welcome_message: optional(data.welcome_message, 4096), allow_opener_close: flag(allow_opener_close),
    form_questions: questions(form_questions), ...overrides(guild, data.category_id, data.staff_role_id),
  };
}

function distinct(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > limit || new Set(value).size !== value.length)
    invalid("Invalid selection");
  return value;
}

function duration(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    invalid("Use whole numbers of zero or more for SLA and inactivity settings.");
  return value;
}

function macroFields(data: Record<string, unknown>) {
  if (typeof data.name !== "string" || !/^[a-z0-9_-]{1,32}$/.test(data.name))
    invalid("Use 1–32 lowercase letters, digits, underscores or hyphens.");
  return { name: data.name, content: required(data.content, 1900) };
}

function forumFields(guild: Guild, data: Record<string, unknown>): Omit<ForumRule, "id"> {
  const forum = guild.channels.cache.get(required(data.channel_id, 20));
  if (forum?.type !== ChannelType.GuildForum) invalid("Choose a forum channel");
  const tag = (value: unknown) => {
    const id = optional(value, 20);
    if (id && !forum.availableTags.some(t => t.id === id)) invalid("Choose a tag from this forum");
    return id;
  };
  const emoji = (value: unknown) => {
    const text = required(value, 100);
    const key = text.toLowerCase();
    if (Object.hasOwn(ticketShortcodes, key)) return ticketShortcodes[key];
    if (!/^(?:<a?:\w+:\d+>|\d{17,20})$/.test(text) &&
        (!/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(text) ||
         [...new Intl.Segmenter().segment(text)].length !== 1)) invalid("Enter one emoji, a shortcode like :wrench:, or a custom emoji ID");
    return text;
  };
  const { auto_reactions = [], resolution_buttons = [], upvote_threshold = 0 } = data;
  if (!Array.isArray(auto_reactions) || auto_reactions.length > 5) invalid("Use up to five reactions");
  const reactions = auto_reactions.map(emoji);
  const approved = new Set(reactions.map(normalizeEmoji));
  if (approved.size !== reactions.length) invalid("Remove duplicate reactions");
  if (!Array.isArray(resolution_buttons) || resolution_buttons.length > 4) invalid("Use up to four buttons");
  const buttons = resolution_buttons.map((b): Resolution => {
    if (!object(b)) invalid("Invalid resolution button");
    const { style = "Secondary" } = b;
    if (style !== "Primary" && style !== "Secondary" && style !== "Success" && style !== "Danger")
      invalid("Invalid button style");
    return { label: required(b.label, 80), tagId: tag(b.tagId), style,
      forwardChannelId: b.forwardChannelId ? textChannel(guild, b.forwardChannelId).id : null,
      lock: !!flag(b.lock ?? false), archive: !!flag(b.archive ?? false) };
  });
  const restrict = flag(data.restrict_starter_reactions ?? false);
  const vote = data.upvote_emoji ? emoji(data.upvote_emoji) : null;
  if (typeof upvote_threshold !== "number" || !Number.isSafeInteger(upvote_threshold) || upvote_threshold < 0)
    invalid("Use a nonnegative whole vote count");
  if (upvote_threshold && !vote) invalid("Choose an upvote emoji");
  if (upvote_threshold && restrict && vote && !approved.has(normalizeEmoji(vote)))
    invalid("Add the upvote emoji to approved reactions");
  return {
    guild_id: guild.id, channel_id: forum.id, enabled: flag(data.enabled ?? true),
    auto_reactions_json: JSON.stringify(reactions), restrict_starter_reactions: restrict,
    resolution_buttons_json: JSON.stringify(buttons), upvote_threshold, upvote_emoji: vote,
    upvote_tag_id: tag(data.upvote_tag_id),
    upvote_forward_channel_id: data.upvote_forward_channel_id ? textChannel(guild, data.upvote_forward_channel_id).id : null,
  };
}

function forumView({ auto_reactions_json, resolution_buttons_json, ...rule }: ForumRule) {
  return { ...rule, auto_reactions: JSON.parse(auto_reactions_json), resolution_buttons: JSON.parse(resolution_buttons_json) };
}

export function registerApi(app: Hono<WebEnv>, db: Database.Database, store: TicketStore, policy = dashboardAccess(db), shutdown?: AbortSignal) {
  const api = app.basePath("/api/guilds/:guildId");
  const metadata = coordination(db);
  api.get("/access", c => c.json(policy.list.all(c.var.guild.id)));
  api.put("/access/:role", async c => {
    const guild = c.var.guild;
    const role = c.req.param("role");
    const data = await body(c);
    if (role === guild.id || !guild.roles.cache.has(role)) invalid("Select a server role other than @everyone.");
    const { work, archive, reporting, deleted } = data;
    if (![work, archive, reporting, deleted].every(value => typeof value === "boolean") ||
        !(work || archive || reporting) || (deleted && !(archive || reporting))) invalid("Choose valid dashboard permissions.");
    policy.save.run(guild.id, role, Number(work), Number(archive), Number(reporting), Number(deleted));
    return c.json({ ok: true });
  });
  api.delete("/access/:role", c => {
    policy.remove.run(c.var.guild.id, c.req.param("role"));
    return c.json({ ok: true });
  });

  async function stillAllowed(guild: Guild, session: WebEnv["Variables"]["session"], id: number) {
    const member = await currentMember(guild, session);
    const access = member && policy.resolve(guild, member);
    return access && access.capabilities.work && access.allows(id, "work");
  }

  api.get("/tickets/closed", async c => {
    const guild = c.var.guild.id;
    const q = c.req.query();
    function date(value?: string) {
      if (!value) return;
      const ms = Date.parse(value + "T00:00:00Z");
      if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) invalid("Invalid date");
      return ms / 1000;
    }
    const from = date(q.from), to = date(q.to);
    if (from !== undefined && to !== undefined && from > to) invalid("Invalid date range");
    const page = Number(q.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > Number.MAX_SAFE_INTEGER / 20) invalid("Invalid page");
    const search = q.search?.trim().replace(/^#/, "");
    for (const id of [search, q.owner, q.closer, q.opener, q.type === "missing" ? "" : q.type]) {
      if (id && !/^\d{1,20}$/.test(id)) invalid("Enter a numeric ID");
    }
    const phrase = q.phrase?.trim();
    if (phrase && (phrase.length > 200 || phrase.includes("\0") || !/[\p{L}\p{N}]/u.test(phrase)))
      invalid("Enter a phrase with letters or numbers, up to 200 characters");
    const result = closedCases(db, guild, { scope: c.var.access.scope("archive"), page, search, phrase, from, until: to === undefined ? undefined : to + 86400,
      opener: q.opener, owner: q.owner, closer: q.closer, type: q.type, tag: q.tag?.normalize("NFKC").trim().replace(/\s+/gu, " ") });
    const user = await names(c.var.guild, result.tickets.flatMap(t => [t.opener_id, t.claimed_by, t.closed_by]));
    const tickets = await Promise.all(result.tickets.map(async ({ transcript_token: token, snippet, ...row }) => {
      const ticket = { ...row, opener_name: user(row.opener_id).name,
        owner_name: row.claimed_by && user(row.claimed_by).name, closer_name: row.closed_by && user(row.closed_by).name };
      if (!token) return { ...ticket, unavailable: "No transcript recorded" };
      if (!/^[a-f0-9]{32}$/.test(token)) return { ...ticket, unavailable: "Invalid transcript reference" };
      const file = await lstat(join(store.dataDir, "transcripts", token + ".html")).catch(() => null);
      if (!file?.isFile()) {
        if (phrase) {
          indexTranscript(db, ticket.id, token, null);
          return null;
        }
        return { ...ticket, unavailable: "Transcript file unavailable" };
      }
      return { ...ticket, url: "/t/" + token, snippet: snippet && escapeHtml(snippet) };
    }));
    return c.json({ tickets: tickets.filter(Boolean), hasNext: result.hasNext,
      coverage: q.opener || !c.var.access.capabilities.configure ? undefined : searchCoverage(db, guild) });
  });

  const archived = db.prepare("SELECT 1 FROM tickets WHERE guild_id=? AND id=? AND status='closed'");
  api.get("/tickets/closed/:ticketId/history", async c => {
    const guild = c.var.guild.id;
    const ticket = Number(c.req.param("ticketId"));
    if (!Number.isSafeInteger(ticket) || !archived.get(guild, ticket) || !c.var.access.allows(ticket, "archive")) return c.notFound();
    const notes = store.ticketNotes.list(guild, ticket).map(n => ({
      author: n.author_name, content: n.content, created_at: n.created_at,
    }));
    const transfers = (await ticketEvents(c.var.guild, ticket)).filter(e => e.id.startsWith("owner-"))
      .map(e => ({ author: e.author.name, content: e.content, created_at: e.created_at }));
    return c.json([...notes, ...transfers].sort((a, b) => a.created_at.localeCompare(b.created_at)));
  });

  const open = db.prepare<[string, string, string | null, string | null], Ticket & { type_name: string; tags: string; unread: string }>(`
    SELECT t.*, COALESCE(tt.name, 'General Support') AS type_name,
      (SELECT json_group_array(name) FROM ticket_tag_links l JOIN ticket_tags USING(guild_id,key)
        WHERE l.guild_id=t.guild_id AND l.ticket_id=t.id) AS tags,
      (SELECT json_group_array(note_id) FROM ticket_mentions m WHERE m.guild_id=t.guild_id
        AND m.ticket_id=t.id AND user_id=? AND read_at IS NULL) AS unread
    FROM tickets t LEFT JOIN ticket_types tt ON tt.id=t.ticket_type_id AND tt.guild_id=t.guild_id
    WHERE t.guild_id=? AND t.status='open' AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) ORDER BY t.id`);
  const lookup = db.prepare<[string, number], Ticket>(
    "SELECT * FROM tickets WHERE guild_id=? AND id=? AND status='open'");
  function ticketFor(c: Context<WebEnv>) {
    const id = c.req.param("ticketId");
    const ticket = id && /^\d+$/.test(id) && lookup.get(c.var.guild.id, Number(id));
    if (!ticket || !c.var.access.allows(ticket.id, "work")) throw new HTTPException(404);
    return ticket;
  }
  async function identity(guild: Guild, id: string) {
    const users = guild.client.users;
    const user = guild.members.cache?.get(id)?.user ?? users.cache.get(id)
      ?? await users.fetch?.(id).catch(() => null);
    return { name: user?.username ?? "Unknown user", avatar: user?.displayAvatarURL?.() ?? null };
  }

  // Look up each account once. Keep the ID when Discord no longer knows it.
  async function names(guild: Guild, ids: (string | null)[]) {
    const unique = [...new Set(ids.filter(id => id !== null))];
    const found = await Promise.all(unique.map(id => identity(guild, id)));
    const map = new Map(unique.map((id, i) => [id, found[i]]));
    return (id: string) => {
      const user = map.get(id);
      return user && user.name !== "Unknown user" ? user : { name: id, avatar: user?.avatar ?? null };
    };
  }
  async function ticketEvents(guild: Guild, ticket: number) {
    const rows = metadata.history.all({ guild: guild.id, ticket });
    // Only ownership events contain account IDs. Tag names may be numbers too.
    const owners = (row: typeof rows[number]) => row.id.startsWith("owner-") ? row.content.match(/\b\d+\b/g) ?? [] : [];
    const user = await names(guild, rows.flatMap(row => [row.actor_id, ...owners(row)]));
    return rows.map(row => ({ ...row, author: user(row.actor_id),
      content: owners(row).length ? row.content.replace(/\b\d+\b/g, id => user(id).name) : row.content }));
  }

  // Staff who can own (or be mentioned in) every listed ticket. The action itself checks again.
  api.get("/tickets/staff", async c => {
    const { guild } = c.var;
    const q = c.req.query("q")?.trim().toLowerCase() ?? "";
    const ids = (c.req.query("tickets") ?? "").split(",").map(Number);
    if (q.length > 32 || ids.length > 10 || !ids.every(id => Number.isSafeInteger(id) && id > 0)) invalid("Invalid staff search");
    const tickets = ids.map(id => {
      const ticket = lookup.get(guild.id, id);
      if (!ticket || !c.var.access.allows(id, "work")) throw new HTTPException(404);
      return ticket;
    });
    const mention = c.req.query("for") === "mention";
    // Without a search, suggest the members Relay already knows.
    const members = new Map([...guild.members.cache].filter(([, member]) =>
      [member.user.username, member.displayName].some(name => name.toLowerCase().includes(q))));
    if (q) for (const [id, member] of await guild.members.search({ query: q, limit: 100 })) members.set(id, member);
    const staff = [...members.values()].filter(member => !member.user.bot &&
      tickets.every(ticket => mention ? policy.resolve(guild, member).allows(ticket.id, "work")
        : canOwn(store, guild, ticket, textChannel(guild, ticket.channel_id), member)));
    return c.json(staff.map(member => ({ id: member.id, name: member.user.username, display: member.displayName }))
      .sort((a, b) => a.display.localeCompare(b.display)).slice(0, 8));
  });

  const backlog = db.prepare<[string, string | null, string | null], QueueTicket>(`
    SELECT status,created_at,last_opener_message_at,last_staff_message_at,first_response_at,claimed_by
    FROM tickets WHERE guild_id=? AND status='open' AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`);
  function queue<T extends QueueTicket>(tickets: T[], guild: string, user: string, now: number) {
    const sla = store.settings.get(guild)?.sla_alert_minutes ?? 0;
    const rows = tickets.map(ticket => ({ ticket, state: queueState(ticket, sla, now) }));
    const counts = { all: rows.length, staff: 0, customer: 0, overdue: 0, unassigned: 0, mine: 0 };
    const owners = new Map<string, number>();
    let longestWaitMs: number | null = null;
    for (const { ticket, state } of rows) {
      counts[state.waiting ? "staff" : "customer"]++;
      if (state.waiting) longestWaitMs = Math.max(longestWaitMs ?? 0, state.waiting_ms);
      if (state.overdue) counts.overdue++;
      if (!ticket.claimed_by) counts.unassigned++;
      else owners.set(ticket.claimed_by, (owners.get(ticket.claimed_by) ?? 0) + 1);
      if (ticket.claimed_by === user) counts.mine++;
    }
    return { rows, counts, owners, longestWaitMs };
  }

  api.get("/tickets/open", async c => {
    const { guild, session } = c.var;
    const scope = c.var.access.scope("work");
    const mode = c.req.query("counts");
    if (mode === "only") return c.json({ counts: queue(backlog.all(guild.id, scope, scope), guild.id, session.user_id, Date.now()).counts });
    const { rows, counts } = queue(open.all(session.user_id, guild.id, scope, scope), guild.id, session.user_id, Date.now());
    rows.sort((a, b) => Number(b.state.overdue) - Number(a.state.overdue)
      || b.state.waiting_ms - a.state.waiting_ms || Number(b.state.waiting) - Number(a.state.waiting));
    const tickets = await Promise.all(rows.map(async ({ ticket: t, state }) => {
      const channel = guild.channels.cache.get(t.channel_id);
      const [opener, claimant] = await Promise.all([identity(guild, t.opener_id),
        t.claimed_by ? identity(guild, t.claimed_by) : null]);
      const answers: unknown = JSON.parse(t.form_answers_json);
      let last;
      try {
        const latest = channel?.type === ChannelType.GuildText ? channel.lastMessage : null;
        if (latest && !latest.partial) last = messageItem(latest, t.opener_id, undefined, guild);
      } catch {
        // An incomplete cached preview must not remove a ticket from the queue.
      }
      return {
        id: t.id, openerId: t.opener_id, priority: t.priority, tags: JSON.parse(t.tags) as string[],
        unreadMentions: JSON.parse(t.unread) as number[], typeId: t.ticket_type_id, type_name: t.type_name, claimed_by: t.claimed_by,
        ownerVersion: t.owner_version, ownerSyncPending: !!t.owner_sync_pending,
        channel_name: channel?.name ?? "Unknown channel", channelId: t.channel_id,
        opener_name: opener.name, opener_avatar: opener.avatar,
        openerUsername: opener.name, openerAvatar: opener.avatar,
        claimedByUsername: claimant?.name ?? null, claimedByAvatar: claimant?.avatar ?? null,
        createdAt: new Date(t.created_at * 1000).toISOString(), firstResponseAt: t.first_response_at,
        lastMessagePreview: last?.content.slice(0, 80) ?? "", lastMessageAt: last?.createdAt ?? t.last_message_at,
        formAnswers: Array.isArray(answers) ? answers : [], ticketTypeName: t.type_name,
        ...state, slaBreached: state.overdue,
      };
    }));
    return c.json(mode === "include" ? { counts, tickets, tags: scope === null ? metadata.tags.all(guild.id) : [...new Set(tickets.flatMap(t => t.tags))].sort() } : tickets);
  });

  api.get("/tickets/:ticketId/messages", async c => {
    const ticket = ticketFor(c);
    const messages = await textChannel(c.var.guild, ticket.channel_id).messages.fetch({ limit: 100 });
    const notes = store.ticketNotes.list(ticket.guild_id, ticket.id);
    const recipients = new Map<number, string[]>();
    for (const { note_id, user_id } of metadata.recipients.all(ticket.guild_id, ticket.id)) {
      const ids = recipients.get(note_id) ?? [];
      ids.push(user_id);
      recipients.set(note_id, ids);
    }
    const events = (await ticketEvents(c.var.guild, ticket.id)).map(row => {
      const timestamp = Date.parse(row.created_at.replace(" ", "T") + "Z");
      return { kind: "event", id: row.id, authorName: row.author.name, authorAvatar: row.author.avatar, content: row.content,
        timestamp, createdAt: new Date(timestamp).toISOString() };
    });
    return c.json([...events, ...messages.map(m => messageItem(m, ticket.opener_id, messages, c.var.guild)), ...notes.map(n =>
      noteItem(n, recipients.get(n.id)))]
      .sort((a, b) => a.timestamp - b.timestamp));
  });

  api.get("/tickets/:ticketId/stream", c => {
    if (shutdown?.aborted) return c.json({ error: "Relay is shutting down" }, 503);
    const ticket = ticketFor(c);
    const headers = {
      "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
    };
    if (c.req.method === "HEAD") return new Response(null, { headers });
    const key = `${ticket.guild_id}:${ticket.id}` as const;
    const signal = c.req.raw.signal;
    const { guild, session } = c.var;
    const connected = () => guild.client.guilds.cache.get(ticket.guild_id) === guild &&
      store.webSessions.isActive(session.token);
    let cleanup: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        const write = (value: string) => controller.enqueue(encoder.encode(value));
        const pending: InboxEvent[] = [];
        let checking = false;
        let closed = false;
        // Keep events ordered while Discord checks access. Logout and disconnect
        // can happen during the lookup, so check both before delivering the batch.
        async function flush() {
          if (checking || closed) return;
          checking = true;
          try {
            if (!connected() || !await stillAllowed(guild, session, ticket.id) || closed || !connected()) return finish();
            if (!pending.length) write(": ping\n\n");
            for (const event of pending) {
              write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
              if (event.kind === "status" && event.status === "closed") return finish();
            }
            pending.length = 0;
          } catch {
            finish();
          } finally {
            checking = false;
          }
        }
        const listen = (event: InboxEvent) => {
          pending.push(event);
          void flush();
        };
        const timer = setInterval(flush, 25000);
        cleanup = () => {
          closed = true;
          clearInterval(timer);
          activeStreams.delete(finish);
          inboxBus.off(key, listen);
          signal.removeEventListener("abort", finish);
        };
        function finish() {
          if (closed) return;
          cleanup();
          controller.close();
        }
        inboxBus.on(key, listen);
        activeStreams.add(finish);
        signal.addEventListener("abort", finish);
        if (signal.aborted) finish();
        else write(": connected\n\n");
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers });
  });

  function inboxContent(value: unknown) {
    return required(typeof value === "string" ? value.trim() : value, 1900);
  }

  api.patch("/tickets/:ticketId/notes/:noteId", async c => {
    const ticket = ticketFor(c);
    const id = c.req.param("noteId");
    if (!/^\d+$/.test(id)) return c.notFound();
    const content = inboxContent((await body(c)).content);
    ticketFor(c);
    const note = store.ticketNotes.updateTicketNote(Number(id), ticket.guild_id, ticket.id, content);
    if (!note) return c.notFound();
    const item = noteItem(note, metadata.recipients.all(ticket.guild_id, ticket.id)
      .filter(r => r.note_id === note.id).map(r => r.user_id));
    publish(ticket, { ...item, kind: "note_update" });
    return c.json(item);
  });

  api.patch("/tickets/:ticketId/messages/:messageId", async c => {
    const ticket = ticketFor(c);
    const { guild, session } = c.var;
    const id = c.req.param("messageId");
    if (!/^\d{1,20}$/.test(id)) return c.notFound();
    const content = inboxContent((await body(c)).content);
    const channel = textChannel(guild, ticket.channel_id);
    let response: Response | undefined;
    await store.run(null, ticket.channel_id, async () => {
      ticketFor(c);
      const message = await channel.messages.fetch(id).catch(() => null);
      if (!message) throw new HTTPException(404);
      if (message.author.id !== guild.client.user.id) throw new HTTPException(403);
      const prefix = staffHeader.exec(message.content)?.[0] ?? `**@${session.username}** (Staff)\n`;
      const edited = await message.edit({ content: prefix + content, allowedMentions: { parse: [] } });
      const item = messageItem(edited, ticket.opener_id, undefined, guild);
      publish(ticket, { ...item, kind: "message_update" });
      response = c.json(item);
    });
    return response ?? c.json({ error: "Ticket action already in progress" }, 409);
  });

  function metadataInput(data: Record<string, unknown>): MetadataChange {
    if ("priority" in data) {
      const value = data.priority;
      if (value !== "Low" && value !== "Normal" && value !== "High" && value !== "Urgent") invalid("Invalid priority");
      return { priority: value };
    }
    const tag = required(data.tag, 128).normalize("NFKC").trim().replace(/\s+/gu, " ");
    if (!tag || tag.length > 32 || /\p{Cc}/u.test(tag)) invalid("Use a tag of 1–32 characters.");
    return { tag, remove: data.remove === true };
  }

  async function closeFromInbox(guild: Guild, user: { id: string; tag: string }, current: Ticket,
    reason: string, stillDue?: () => boolean) {
    const settings = store.settings.get(guild.id);
    if (!settings?.ticket_log_channel_id) throw new TicketCloseError("Configure a private ticket log before closing.");
    const type = current.ticket_type_id && store.ticketTypes.get(guild.id, current.ticket_type_id);
    await closeTicket({ guild, client: guild.client, user }, store, current, textChannel(guild, current.channel_id),
      settings.ticket_log_channel_id, type ? type.name : "General Support",
      reason, !!settings.dm_transcript_to_opener, stillDue);
  }

  api.post("/tickets/bulk", async c => {
    const { guild, session } = c.var;
    const user = { id: session.user_id, tag: session.username };
    const data = await body(c);
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > 10) invalid("Select 1–10 tickets.");
    const ids = new Set<number>();
    const items = data.items.map(item => {
      if (!object(item) || typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id < 1 ||
          ids.has(item.id) || typeof item.ownerVersion !== "number" || !Number.isSafeInteger(item.ownerVersion) ||
          item.ownerVersion < 0) invalid("Select distinct tickets with ownership versions.");
      ids.add(item.id);
      return { id: item.id, ownerVersion: item.ownerVersion };
    });
    function operation() {
      switch (data.action) {
        case "close":
          if (data.confirmed !== true) invalid("Confirm closure after reviewing the selected tickets.");
          return { action: "close", reason: required(data.reason, 1024) } as const;
        case "assign": {
          const owner = required(data.ownerId, 20);
          if (!/^\d{17,20}$/.test(owner)) invalid("Enter a staff Discord user ID.");
          return { action: "assign", owner } as const;
        }
        case "priority": return { action: "metadata", change: metadataInput({ priority: data.priority }) } as const;
        case "tag": return { action: "metadata", change: metadataInput({ tag: data.tag, remove: data.remove }) } as const;
        default: invalid("Unknown bulk action.");
      }
    }
    const op = operation();
    type Outcome = { id: number; status: "success" | "conflict" | "failed"; message?: string; ownerVersion?: number };
    const results: Outcome[] = [];
    const connected = () => guild.client.guilds.cache.get(guild.id) === guild && store.webSessions.isActive(session.token);
    async function apply({ id, ownerVersion }: typeof items[number]): Promise<Outcome> {
      const conflict: Outcome = { id, status: "conflict", message: "Ticket closed, unavailable or ownership changed." };
      const ticket = lookup.get(guild.id, id);
      if (!ticket || !c.var.access.allows(id, "work")) return conflict;
      let result: Outcome = { id, status: "conflict", message: "Another action is in progress." };
      try {
        await store.run(null, ticket.channel_id, async () => {
          if (!connected() || !await stillAllowed(guild, session, ticket.id) || !connected()) {
            result = { id, status: "failed", message: "Guild access could not be verified." };
            return;
          }
          const current = lookup.get(guild.id, id);
          if (!current || current.owner_version !== ownerVersion || current.channel_id !== ticket.channel_id) {
            result = conflict;
            return;
          }
          if (op.action === "metadata") {
            metadata.change(current, user.id, op.change);
            publish(current, { kind: "metadata" });
          } else if (op.action === "assign") {
            if (current.claimed_by !== op.owner || current.owner_sync_pending) {
              const change = await updateOwnership(store, current, guild, textChannel(guild, current.channel_id), user, op.owner);
              if (change.error) {
                result = { id, status: change.status === 409 ? "conflict" : "failed", message: change.error };
                return;
              }
              if (!change.synced) {
                result = { id, status: "failed", message: "Owner saved. Discord controls need an update.",
                  ownerVersion: ownerVersion + Number(current.claimed_by !== op.owner) };
                return;
              }
            }
          } else {
            await closeFromInbox(guild, user, current, op.reason, () =>
              connected() && lookup.get(guild.id, id)?.owner_version === ownerVersion);
            if (lookup.get(guild.id, id)) {
              result = conflict;
              return;
            }
          }
          result = { id, status: "success" };
        });
      } catch (error) {
        return { id, status: "failed", message: error instanceof TicketCloseError ? error.message :
          "Could not complete the action. Check the ticket channel and retry." };
      }
      return result;
    }
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const index = next++;
        results[index] = await apply(items[index]);
      }
    }
    await Promise.all([worker(), worker()]);
    return c.json({ results });
  });

  api.post("/tickets/:ticketId/:action", async c => {
    const ticket = ticketFor(c);
    const { guild, session } = c.var;
    const user = { id: session.user_id, tag: session.username };
    const action = c.req.param("action");
    if (!["metadata", "read", "notes", "reply", "claim", "unclaim", "assign", "transfer", "sync-owner", "close"].includes(action)) return c.notFound();
    const data = await body(c);
    let response: Response | undefined;
    await store.run(null, ticket.channel_id, async () => {
      const mentions: string[] = [];
      if (data.mentions !== undefined) {
        if (!Array.isArray(data.mentions) || data.mentions.length > 5 ||
            !(action === "notes" || (["assign", "transfer", "unclaim"].includes(action) && optional(data.summary, 1900))))
          invalid("Mention up to five staff members in a private note.");
        for (const id of new Set(data.mentions)) {
          if (typeof id !== "string" || !/^\d{17,20}$/.test(id)) invalid("Enter valid Discord user IDs.");
          const member = await guild.members.fetch({ user: id, force: true }).catch(() => null);
          if (!member || member.id !== id || member.user?.bot ||
              !policy.resolve(guild, member).allows(ticket.id, "work"))
            invalid("Only staff with dashboard access to this ticket can be mentioned.");
          mentions.push(id);
        }
      }
      const current = ticketFor(c);
      if (action === "read") {
        if (!Number.isSafeInteger(data.noteId)) invalid("Invalid note ID");
        metadata.read.run(guild.id, ticket.id, data.noteId, user.id);
        response = c.json({ ok: true });
        return;
      }
      if (action === "metadata") {
        metadata.change(current, user.id, metadataInput(data));
        publish(current, { kind: "metadata" });
        response = c.json({ ok: true });
        return;
      }
      if (action === "notes") {
        const note = store.ticketNotes.add({ guild_id: guild.id, ticket_id: ticket.id,
          author_id: user.id, author_name: user.tag, content: inboxContent(data.content) }, mentions)!;
        const event = noteItem(note, mentions);
        publish(current, event);
        response = c.json(event);
        return;
      }
      const channel = textChannel(guild, ticket.channel_id);
      if (action === "reply") {
        const content = inboxContent(data.content);
        const id = data.replyToMessageId;
        if (id !== undefined && (typeof id !== "string" || !/^\d{17,20}$/.test(id)))
          invalid("Invalid reply target");
        const sent = await channel.send({
          content: `**@${user.tag}** (Staff)\n${content}`,
          allowedMentions: { parse: [], repliedUser: true },
          ...(id ? { reply: { messageReference: id, failIfNotExists: false } } : {}),
        });
        const event = messageItem(sent, ticket.opener_id, undefined, guild);
        store.tickets.recordMessage(guild.id, channel.id, user.id, event.createdAt, true);
        publish(current, event);
        response = c.json(event);
        return;
      }
      if (action !== "close") {
        const version = data.ownerVersion ?? (action === "claim" ? 0 : undefined);
        if (version !== current.owner_version ||
            ((action === "claim" || action === "assign") && current.claimed_by) ||
            ((action === "unclaim" || action === "transfer") && !current.claimed_by)) {
          response = c.json({ error: "Ownership changed. Check the current owner and try again." }, 409);
          return;
        }
        const target = action === "claim" ? user.id : action === "unclaim" ? null :
          action === "sync-owner" ? current.claimed_by : required(data.ownerId, 20);
        if ((action === "assign" || action === "transfer") &&
            (!target || !/^\d{17,20}$/.test(target) || target === current.claimed_by))
          invalid("Enter a different staff member’s Discord user ID.");
        const result = await updateOwnership(store, current, guild, channel, user, target, optional(data.summary, 1900), undefined, mentions);
        response = result.error ? c.json({ error: result.error }, result.status) : c.json(result);
        return;
      } else {
        await closeFromInbox(guild, user, current, optional(data.reason, 1024) ?? "No reason provided");
      }
      response = c.json({ ok: true });
    });
    return response ?? c.json({ error: "Ticket action already in progress" }, 409);
  });
  const recent = db.prepare<[string], { transcript_token: string }>(`
    SELECT id, channel_id, ticket_type_id, opener_id, closed_by, closed_at, close_reason, transcript_token
    FROM tickets WHERE guild_id = ? AND status = 'closed' AND transcript_token IS NOT NULL
    ORDER BY closed_at DESC, id DESC LIMIT 100
  `);
  api.get("/transcripts", c => c.json(recent.all(c.var.guild.id).map(({ transcript_token, ...ticket }) =>
    ({ ...ticket, url: "/t/" + transcript_token }))));

  api.get("/resources", c => {
    const guild = c.var.guild;
    const brief = ({ id, name }: { id: string; name: string }) => ({ id, name });
    const channels = [...guild.channels.cache.values()];
    const text = channels.filter(ch => ch.type === ChannelType.GuildText);
    const roles = [...guild.roles.cache.values()];
    return c.json({
      forums: channels.filter(ch => ch.type === ChannelType.GuildForum).map(ch => ({
        ...brief(ch), availableTags: ch.availableTags.map(({ id, name, emoji }) => ({ id, name, emoji })),
      })),
      categories: channels.filter(ch => ch.type === ChannelType.GuildCategory).map(brief),
      channels: text.map(brief),
      logChannels: text.filter(ch => isPrivateTicketLog(guild, ch, store.tickets)).map(brief),
      roles: roles.filter(canAssign).map(brief),
      staffRoles: roles.filter(role => role.id !== guild.id).map(brief),
    });
  });

  api.get("/setup", async c => {
    const { guild } = c.var;
    const me = guild.members.me ?? await guild.members.fetchMe();
    const config = store.settings.get(guild.id);
    const category = guild.channels.cache.get(config?.ticket_category_id ?? "");
    const log = guild.channels.cache.get(config?.ticket_log_channel_id ?? "");
    const missing = me.permissions.missing(ticketPermissions).map(name => name.replace(/([a-z])([A-Z])/g, "$1 $2"));
    const steps = {
      permissions: !missing.length,
      // A private category hides itself from Relay unless its role is added there.
      category: !category || category.permissionsFor(me)?.has(["ViewChannel", "ManageChannels"]) === true,
      routing: category?.type === ChannelType.GuildCategory && guild.roles.cache.has(config?.staff_role_id ?? "") &&
        log?.type === ChannelType.GuildText && isPrivateTicketLog(guild, log, store.tickets),
      types: store.ticketTypes.list(guild.id).length > 0,
      panel: store.ticketPanels.list(guild.id).length > 0,
    };
    return c.json({ missing, steps, done: Object.values(steps).every(Boolean) });
  });

  const rules = store.forumRules;
  api.get("/forum-rules", c => c.json(rules.list(c.var.guild.id).map(forumView)));
  api.post("/forum-rules", async c => {
    const fields = forumFields(c.var.guild, await body(c));
    if (rules.list(fields.guild_id).some(r => r.channel_id === fields.channel_id))
      invalid("This forum already has a rule");
    return c.json(forumView(rules.upsert(fields)!), 201);
  });
  api.put("/forum-rules/:id", async c => {
    const data = await body(c);
    const rule = rules.list(c.var.guild.id).find(r => r.id === Number(c.req.param("id")));
    if (!rule) return c.notFound();
    const fields = forumFields(c.var.guild, data);
    if (fields.channel_id !== rule.channel_id) invalid("Create a separate rule for another forum");
    return c.json(forumView(rules.upsert(fields)!));
  });
  api.delete("/forum-rules/:id", c => rules.remove(c.var.guild.id, Number(c.req.param("id")))
    ? c.json({ ok: true }) : c.notFound());

  const macros = store.ticketMacros;
  api.get("/macros", c => {
    const rows = macros.list(c.var.guild.id);
    const id = c.req.query("ticketId");
    if (id === undefined) return c.var.access.capabilities.configure ? c.json(rows) : c.notFound();
    const ticket = lookup.get(c.var.guild.id, Number(id));
    if (!ticket || !c.var.access.allows(ticket.id, "work")) return c.notFound();
    return c.json(rows.map(m => ({ name: m.name, content: renderMacro(m.content, ticket, c.var.session.user_id) })));
  });
  api.post("/macros", async c => {
    const fields = macroFields(await body(c));
    const guild_id = c.var.guild.id;
    const rows = macros.list(guild_id);
    if (rows.length >= 50) invalid("Each server can have up to 50 macros.");
    if (rows.some(m => m.name === fields.name)) invalid("Macro name already in use.");
    return c.json(macros.upsert({ guild_id, ...fields, created_by: c.var.session.user_id }), 201);
  });
  const editMacro = db.prepare<[string, string, string, number], TicketMacro>(`
    UPDATE ticket_macros SET name=?, content=?, updated_at=CURRENT_TIMESTAMP
    WHERE guild_id=? AND id=? RETURNING *`);
  api.put("/macros/:id", async c => {
    const data = await body(c);
    const rows = macros.list(c.var.guild.id);
    const current = rows.find(m => m.id === Number(c.req.param("id")));
    if (!current) return c.notFound();
    const { name, content } = macroFields({ ...current, ...data });
    if (rows.some(m => m.id !== current.id && m.name === name)) invalid("Macro name already in use.");
    return c.json(editMacro.get(name, content, c.var.guild.id, current.id));
  });
  api.delete("/macros/:id", c => macros.remove(c.var.guild.id, Number(c.req.param("id")))
    ? c.json({ ok: true }) : c.notFound());

  const report = ticketAnalytics(db);
  api.get("/analytics", c => {
    const days = Number(c.req.query("days") ?? 30);
    if (![7, 30, 90].includes(days)) invalid("Choose 7, 30 or 90 days.");
    const { guild, session } = c.var;
    const liveOnly = c.req.query("live") === "1";
    const scope = c.var.access.scope("reporting", liveOnly);
    const timestamp = Date.now();
    const now = Math.floor(timestamp / 1000);
    const { counts, owners, longestWaitMs } = queue(backlog.all(guild.id, scope, scope), guild.id, session.user_id, timestamp);
    const username = (id: string) => guild.members?.cache?.get(id)?.user.username
      ?? guild.client?.users?.cache.get(id)?.username ?? id;
    const workload = [...owners].map(([userId, count]) => ({ userId, count, username: username(userId) }))
      .sort((a, b) => b.count - a.count || a.userId.localeCompare(b.userId));
    const live = { counts, openCount: counts.all, longestWaitMs, workload };
    if (liveOnly) return c.json(live);
    const stats = report({ scope, guild: guild.id, since: now - days * 86400, now }, guild.client?.user?.id ?? "", owners);
    return c.json({ ...live, ...stats, staffLeaderboard: stats.staffLeaderboard.map(row =>
      ({ ...row, username: username(row.userId) })) });
  });

  const settings = (guild_id: string) => store.settings.get(guild_id) ?? {
    guild_id, ticket_category_id: null, ticket_log_channel_id: null, staff_role_id: null, dm_transcript_to_opener: 0,
    sla_alert_minutes: 0, inactivity_warn_hours: 0, inactivity_close_hours: 0,
  };
  api.get("/settings", c => c.json(settings(c.var.guild.id)));
  api.put("/settings", async c => {
    const guild = c.var.guild;
    const input = await body(c);
    const data = { ...settings(guild.id), ...input };
    const { category_id, staff_role_id } = overrides(guild, data.ticket_category_id, data.staff_role_id);
    const log = data.ticket_log_channel_id == null ? null : textChannel(guild, data.ticket_log_channel_id);
    if (log && !isPrivateTicketLog(guild, log, store.tickets))
      invalid("Choose a private log channel outside tickets. Hide the log from @everyone.");
    store.settings.upsert({
      guild_id: guild.id, ticket_category_id: category_id, staff_role_id,
      ticket_log_channel_id: log?.id ?? null,
      dm_transcript_to_opener: flag(data.dm_transcript_to_opener),
      sla_alert_minutes: duration(data.sla_alert_minutes),
      inactivity_warn_hours: duration(data.inactivity_warn_hours),
      inactivity_close_hours: duration(data.inactivity_close_hours),
    });
    return c.json(settings(guild.id));
  });

  const types = store.ticketTypes;
  api.get("/ticket-shortcodes", c => c.json(ticketShortcodes));
  api.get("/ticket-types", c => c.json(types.list(c.var.guild.id).map(type => {
    const key = type.emoji?.trim().toLowerCase();
    return key && Object.hasOwn(ticketShortcodes, key) ? { ...type, emoji: ticketShortcodes[key] } : type;
  })));
  api.post("/ticket-types", async c => c.json(types.create(ticketType(c.var.guild, await body(c))), 201));
  api.put("/ticket-types/:id", async c => {
    const input = await body(c);
    const existing = types.get(c.var.guild.id, Number(c.req.param("id")));
    if (!existing) return c.notFound();
    const updated = { id: existing.id, ...ticketType(c.var.guild, { ...existing, ...input }) };
    types.update(updated);
    return c.json(updated);
  });
  api.delete("/ticket-types/:id", c => types.remove(c.var.guild.id, Number(c.req.param("id")))
    ? c.json({ ok: true }) : c.notFound());

  api.post("/panels/publish", async c => {
    const guild = c.var.guild;
    const data = await body(c);
    const { layout } = data;
    if (layout !== "buttons" && layout !== "select") invalid("Invalid layout");
    const typeIds = distinct(data.type_ids, 25).map(id => {
      if (typeof id !== "number" || !Number.isSafeInteger(id) || !types.get(guild.id, id)) invalid("Unknown type");
      return id;
    });
    return c.json(await publishPanel({
      guild, channelId: textChannel(guild, data.channel_id).id, typeIds, layout, appearance: panelAppearance(data, "#111114"),
      title: required(data.title, 256), description: required(data.description, 4096),
    }, store), 201);
  });

  const monitors = store.uptimeMonitors;
  api.get("/monitors", c => c.json(monitors.list(c.var.guild.id).map(row => ({
    ...row, uptime_24h: monitors.uptime(row.id),
  }))));
  api.delete("/monitors/:id", c => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || !monitors.remove(c.var.guild.id, id))
      return c.json({ error: "Monitor not found" }, 404);
    return c.json({ ok: true });
  });

  async function createMonitor(guild: Guild, data: Record<string, unknown>) {
    const { type } = data;
    if (type !== "http" && type !== "minecraft") invalid("Choose HTTP or Minecraft");
    const channel = textChannel(guild, data.channel_id);
    const alert = data.alert_channel_id ? textChannel(guild, data.alert_channel_id) : null;
    const target = required(data.target, type === "http" ? 2048 : 256);
    const expected = type === "http" ? data.expected_status ?? 200 : 200;
    if (typeof expected !== "number") invalid("Expected a numeric HTTP status");
    try {
      return await publishMonitor(monitors, channel, {
        type, target, name: optional(data.name, 256) ?? target.slice(0, 256),
        guild_id: guild.id, alert_channel_id: alert?.id ?? null, expected_status: expected,
      });
    } catch (error) {
      if (error instanceof InvalidTarget) invalid(error.message);
      throw error;
    }
  }
  api.post("/monitors", async c => c.json(await createMonitor(c.var.guild, await body(c)), 201));

  // The original single-server API addresses the first Minecraft monitor.
  const legacy = (guild: string) => monitors.list(guild).find(row => row.type === "minecraft");
  const legacyView = (row: ReturnType<typeof legacy>) => row ?
    { ...row, server_address: row.target, display_name: row.name } : null;
  api.get("/status", c => c.json(legacyView(legacy(c.var.guild.id))));
  api.delete("/status", c => {
    const row = legacy(c.var.guild.id);
    if (row) monitors.remove(row.guild_id, row.id);
    return c.json({ ok: true });
  });
  api.put("/status", async c => {
    const data = await body(c);
    const previous = legacy(c.var.guild.id);
    const row = await createMonitor(c.var.guild, { type: "minecraft", channel_id: data.channel_id,
      target: data.server_address, name: data.display_name });
    if (previous) monitors.remove(previous.guild_id, previous.id);
    return c.json(legacyView(row));
  });

  api.get("/roles/settings", c => c.json({ cooldown_seconds: store.selfRoles.cooldown(c.var.guild.id) }));
  api.put("/roles/settings", async c => {
    if (!c.var.member.permissions.has(PermissionFlagsBits.ManageRoles))
      return c.json({ error: "Manage Roles required" }, 403);
    const { cooldown_seconds } = await body(c);
    if (typeof cooldown_seconds !== "number" || !Number.isInteger(cooldown_seconds) ||
        cooldown_seconds < 0 || cooldown_seconds > 3600) invalid("Choose a cooldown from 0 to 3600 seconds");
    store.selfRoles.setCooldown(c.var.guild.id, cooldown_seconds);
    return c.json({ cooldown_seconds });
  });

  api.post("/roles/publish", async c => {
    const guild = c.var.guild;
    const data = await body(c);
    const channel = textChannel(guild, data.channel_id);
    const ids = distinct(data.role_ids, 5);
    const member = c.var.member;
    if (!member.permissions.has(PermissionFlagsBits.ManageRoles)) return c.json({ error: "Manage Roles required" }, 403);
    const { buttons: options = {}, buttons_per_row: width = 5 } = data;
    if (!object(options)) invalid("Invalid button options");
    if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > 5)
      invalid("Choose 1 to 5 buttons per row");
    const buttons = ids.map(id => {
      const role = typeof id === "string" && guild.roles.cache.get(id);
      if (!role || !canAssign(role) ||
          (member.id !== guild.ownerId && member.roles.highest.comparePositionTo(role) <= 0))
        invalid("Role is unavailable or too high");
      const config = options[role.id] ?? {};
      if (!object(config)) invalid("Invalid role button");
      const style = config.style ?? "Secondary";
      if (style !== "Primary" && style !== "Secondary" && style !== "Success" && style !== "Danger")
        invalid("Invalid button style");
      const button = new ButtonBuilder().setStyle(ButtonStyle[style])
        .setLabel(optional(config.label, 80) ?? role.name.slice(0, 80))
        .setCustomId("role:toggle:" + role.id);
      const emoji = panelEmoji(optional(config.emoji, 100), role.name);
      if (emoji) button.setEmoji(emoji);
      return button;
    });
    const embed = panelEmbed(required(data.title, 256),
      optional(data.description, 4096) ?? "Select a role to add or remove it.", panelAppearance(data, "#f4b942"));
    const components = [];
    for (let i = 0; i < buttons.length; i += width)
      components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + width)));
    const payload = { embeds: [embed], components };
    const message = await channel.send(payload);
    store.selfRoles.savePanel(guild.id, channel.id, message.id, payload);
    return c.json({ message_id: message.id }, 201);
  });
}
