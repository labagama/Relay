import { panelEmoji, resolveTicketEmoji, ticketShortcodes } from "../services/ticketEmoji.js";
import { renderMacro } from "../commands/macro.js";
import { normalizeEmoji, type Resolution } from "../services/forumAutomation.js";
import type { ForumRule, TicketMacro } from "../db/v3.js";
import type Database from "better-sqlite3";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, PermissionFlagsBits, type Guild,
} from "discord.js";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Ticket } from "../db/repositories.js";
import { closeTicket, isPrivateTicketLog, showClaim, type TicketStore } from "../interactions/tickets.js";
import { activeStreams, inboxBus, messageItem, noteItem, publish, staffHeader, type InboxEvent } from "../services/inboxBus.js";
import type { FormQuestion, TicketType } from "../db/ticketTypes.js";
import { canAssign } from "../interactions/roles.js";
import { publishPanel } from "../services/panels.js";
import { InvalidTarget, publishMonitor } from "../services/monitorPoller.js";
import { currentAdmin, type WebEnv } from "./auth.js";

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

export function registerApi(app: Hono<WebEnv>, db: Database.Database, store: TicketStore, shutdown?: AbortSignal) {
  const api = app.basePath("/api/guilds/:guildId");
  const open = db.prepare<[string], Ticket & { type_name: string }>(`
    SELECT t.*, COALESCE(tt.name, 'General Support') AS type_name
    FROM tickets t LEFT JOIN ticket_types tt ON tt.id=t.ticket_type_id AND tt.guild_id=t.guild_id
    WHERE t.guild_id=? AND t.status='open' ORDER BY t.id`);
  const lookup = db.prepare<[string, number], Ticket>(
    "SELECT * FROM tickets WHERE guild_id=? AND id=? AND status='open'");
  function ticketFor(c: Context<WebEnv>) {
    const id = c.req.param("ticketId");
    const ticket = id && /^\d+$/.test(id) && lookup.get(c.var.guild.id, Number(id));
    if (!ticket) throw new HTTPException(404);
    return ticket;
  }
  async function identity(guild: Guild, id: string) {
    const users = guild.client.users;
    const user = guild.members.cache?.get(id)?.user ?? users.cache.get(id)
      ?? await users.fetch?.(id).catch(() => null);
    return { name: user?.username ?? "Unknown user", avatar: user?.displayAvatarURL?.() ?? null };
  }

  api.get("/tickets/open", async c => {
    const { guild } = c.var;
    const sla = store.settings.get(guild.id)?.sla_alert_minutes ?? 0;
    const now = Date.now();
    return c.json(await Promise.all(open.all(guild.id).map(async t => {
      const channel = guild.channels.cache.get(t.channel_id);
      const latest = channel?.type === ChannelType.GuildText
        ? channel.lastMessage ?? (await channel.messages.fetch({ limit: 1 }).catch(() => null))?.first()
        : null;
      const [opener, claimant] = await Promise.all([identity(guild, t.opener_id),
        t.claimed_by ? identity(guild, t.claimed_by) : null]);
      const since = t.last_opener_message_at ? Date.parse(t.last_opener_message_at) : t.created_at * 1000;
      const waiting = !t.last_staff_message_at || since > Date.parse(t.last_staff_message_at);
      const slaBreached = !t.first_response_at && sla > 0 && now - t.created_at * 1000 >= sla * 60000;
      const answers: unknown = JSON.parse(t.form_answers_json);
      const last = latest && !latest.partial ? messageItem(latest, t.opener_id, undefined, guild) : null;
      return {
        id: t.id, type_name: t.type_name, claimed_by: t.claimed_by,
        channel_name: channel?.name ?? "Unknown channel", channelId: t.channel_id,
        opener_name: opener.name, opener_avatar: opener.avatar,
        openerUsername: opener.name, openerAvatar: opener.avatar,
        claimedByUsername: claimant?.name ?? null, claimedByAvatar: claimant?.avatar ?? null,
        createdAt: new Date(t.created_at * 1000).toISOString(), firstResponseAt: t.first_response_at,
        lastMessagePreview: last?.content.slice(0, 80) ?? "", lastMessageAt: last?.createdAt ?? null,
        formAnswers: Array.isArray(answers) ? answers : [], ticketTypeName: t.type_name, slaBreached,
        waiting, waiting_ms: waiting ? Math.max(0, now - since) : 0, overdue: slaBreached,
      };
    })));
  });

  api.get("/tickets/:ticketId/messages", async c => {
    const ticket = ticketFor(c);
    const messages = await textChannel(c.var.guild, ticket.channel_id).messages.fetch({ limit: 100 });
    const notes = store.ticketNotes.list(ticket.guild_id, ticket.id);
    return c.json([...messages.map(m => messageItem(m, ticket.opener_id, messages, c.var.guild)), ...notes.map(noteItem)]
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
            if (!connected() || !await currentAdmin(guild, session) || closed || !connected()) return finish();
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
    const item = noteItem(note);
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

  const assign = db.prepare("UPDATE tickets SET claimed_by=? WHERE guild_id=? AND id=? AND status='open'");
  api.post("/tickets/:ticketId/:action", async c => {
    const ticket = ticketFor(c);
    const { guild, session } = c.var;
    const user = { id: session.user_id, tag: session.username };
    const action = c.req.param("action");
    if (!["notes", "reply", "claim", "unclaim", "close"].includes(action)) return c.notFound();
    const data = action === "claim" || action === "unclaim" ? {} : await body(c);
    let response: Response | undefined;
    await store.run(null, ticket.channel_id, async () => {
      const current = ticketFor(c);
      if (action === "notes") {
        const note = store.ticketNotes.add({ guild_id: guild.id, ticket_id: ticket.id,
          author_id: user.id, author_name: user.tag, content: inboxContent(data.content) })!;
        const event = noteItem(note);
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
        store.tickets.recordMessage(guild.id, channel.id, "web:" + user.id, event.createdAt);
        publish(current, event);
        response = c.json(event);
        return;
      }
      if (action === "claim" || action === "unclaim") {
        const claimed_by = action === "claim" ? user.id : null;
        assign.run(claimed_by, guild.id, ticket.id);
        publish(current, { kind: "status", status: "open", claimed_by });
        if (!claimed_by) {
          response = c.json({ ok: true });
          return;
        }
        // Older tickets have no stored control message ID. Find Relay's first post.
        await showClaim(current, user.tag, async () => {
          const first = await channel.messages.fetch({ after: "0", limit: 10 });
          return first.find(m => m.author.id === guild.client.user.id &&
            m.embeds[0]?.title?.startsWith(`#${ticket.id} · `));
        });
      } else {
        const settings = store.settings.get(guild.id);
        if (!settings?.ticket_log_channel_id) invalid("Configure a private ticket log before closing.");
        const type = current.ticket_type_id && store.ticketTypes.get(guild.id, current.ticket_type_id);
        await closeTicket({ guild, client: guild.client, user }, store, current, channel,
          settings.ticket_log_channel_id, type ? type.name : "General Support",
          optional(data.reason, 1024) ?? "No reason provided", !!settings.dm_transcript_to_opener);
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
    if (id === undefined) return c.json(rows);
    const ticket = lookup.get(c.var.guild.id, Number(id));
    if (!ticket) return c.notFound();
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

  const totals = db.prepare<{ guild: string; since: number }, {
    openCount: number; closedInWindow: number; avgFirstResponseSeconds: number | null; slaBreachCount: number;
  }>(`
    SELECT count(*) FILTER (WHERE status='open') AS openCount,
      count(*) FILTER (WHERE status='closed' AND closed_at>=@since) AS closedInWindow,
      avg(unixepoch(first_response_at)-created_at) FILTER (WHERE created_at>=@since) AS avgFirstResponseSeconds,
      count(*) FILTER (WHERE unixepoch(sla_alerted_at)>=@since) AS slaBreachCount
    FROM tickets WHERE guild_id=@guild`);
  // Tickets have no claim timestamp or responder ID. Attribute response time to
  // the claimant (otherwise the closer), and count claims by ticket creation.
  const leaderboard = db.prepare<{ guild: string; since: number; bot: string }, {
    userId: string; claimedCount: number; closedCount: number; avgResponseSeconds: number | null;
  }>(`
    WITH activity AS (
      SELECT claimed_by AS userId, 1 AS claimed, 0 AS closed,
        unixepoch(first_response_at)-created_at AS seconds
      FROM tickets WHERE guild_id=@guild AND created_at>=@since
      UNION ALL
      SELECT closed_by, 0, 1, CASE WHEN claimed_by IS NULL THEN unixepoch(first_response_at)-created_at END
      FROM tickets WHERE guild_id=@guild AND status='closed' AND closed_at>=@since AND closed_by<>opener_id
    )
    SELECT userId, sum(claimed) AS claimedCount, sum(closed) AS closedCount, avg(seconds) AS avgResponseSeconds
    FROM activity WHERE userId IS NOT NULL AND userId<>@bot
    GROUP BY userId ORDER BY closedCount DESC, claimedCount DESC, userId`);
  api.get("/analytics", c => {
    const days = Number(c.req.query("days") ?? 30);
    if (!Number.isSafeInteger(days) || days < 1) invalid("Use a positive whole number of days.");
    const { guild } = c.var;
    const range = { guild: guild.id, since: Math.floor(Date.now() / 1000) - days * 86400 };
    const staffLeaderboard = leaderboard.all({ ...range, bot: guild.client?.user?.id ?? "" }).map(row => ({
      ...row, username: guild.members?.cache.get(row.userId)?.user.username
        ?? guild.client?.users?.cache.get(row.userId)?.username ?? row.userId,
    }));
    return c.json({ ...totals.get(range), staffLeaderboard });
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
      guild, channelId: textChannel(guild, data.channel_id).id, typeIds, layout,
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
    const { buttons: options = {}, color = "#f5a524", buttons_per_row: width = 5 } = data;
    if (!object(options)) invalid("Invalid button options");
    if (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > 5)
      invalid("Choose 1 to 5 buttons per row");
    if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) invalid("Invalid embed color");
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
    const embed = new EmbedBuilder().setColor(parseInt(color.slice(1), 16)).setTitle(required(data.title, 256))
      .setDescription(optional(data.description, 4096) ?? "Select a role to add or remove it.");
    const footer = optional(data.footer, 2048);
    if (footer) embed.setFooter({ text: footer });
    if (embed.length > 6000) invalid("Keep title, description and footer within 6000 characters");
    for (const key of ["thumbnail", "image"]) {
      const url = optional(data[key], 2048);
      if (!url) continue;
      if (!URL.canParse(url) || new URL(url).protocol !== "https:") invalid("Use HTTPS image URLs");
      if (key === "thumbnail") embed.setThumbnail(url);
      else embed.setImage(url);
    }
    const components = [];
    for (let i = 0; i < buttons.length; i += width)
      components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + width)));
    const payload = { embeds: [embed], components };
    const message = await channel.send(payload);
    store.selfRoles.savePanel(guild.id, channel.id, message.id, payload);
    return c.json({ message_id: message.id }, 201);
  });
}
