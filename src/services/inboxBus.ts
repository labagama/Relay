import { EventEmitter } from "node:events";
import type { Guild, Message } from "discord.js";
import type { Ticket } from "../db/repositories.js";
import type { TicketNote } from "../db/v3.js";

export const staffHeader = /^\*\*@([^\n]+)\*\* \(Staff\)\n/;

function display(message: Message, guild: Guild | null) {
  const client = guild?.client ?? message.client;
  const own = message.author.id === client?.user?.id;
  const match = own ? staffHeader.exec(message.content) : null;
  const editableBody = message.content.slice(match?.[0].length ?? 0);
  const content = editableBody.replace(/<(@[!&]?|#)(\d+)>/g, (_, prefix, id) => {
    if (prefix === "#") return "#" + (guild?.channels.cache.get(id)?.name ?? "channel");
    if (prefix === "@&") return "@" + (guild?.roles.cache?.get(id)?.name ?? "role");
    const member = guild?.members.cache?.get(id);
    return "@" + (member?.displayName ?? member?.user.username ?? message.mentions?.users.get(id)?.username
      ?? client?.users.cache.get(id)?.username ?? "user");
  });
  return {
    authorName: match?.[1] ?? message.author.username ?? message.author.tag,
    isStaffReply: !!match, canEdit: own && !!match, content, editableBody,
  };
}

export function messageItem(message: Message, opener: string, batch?: ReadonlyMap<string, Message>,
  guild = message.guild) {
  const info = display(message, guild);
  const id = message.reference?.messageId;
  const original = id && (batch?.get(id) ?? message.channel?.messages.cache?.get(id));
  const source = original && !original.partial ? display(original, guild) : null;
  const timestamp = message.createdTimestamp;
  return {
    kind: "message" as const, id: message.id, timestamp,
    ...info, author: info.authorName, authorId: message.author.id,
    authorAvatar: message.author.displayAvatarURL?.() ?? null, isBot: !!message.author.bot,
    staff: info.isStaffReply || (!message.author.bot && message.author.id !== opener),
    createdAt: new Date(timestamp).toISOString(),
    editedAt: message.editedTimestamp == null ? null : new Date(message.editedTimestamp).toISOString(),
    replyTo: id ? { id, authorName: source?.authorName ?? "Original message",
      preview: source ? source.content.slice(0, 80) : "Unavailable" } : null,
    attachments: Array.from(message.attachments?.values() ?? [], a => ({
      name: a.name, url: a.url, contentType: a.contentType ?? null,
      isImage: a.contentType?.startsWith("image/") ?? /\.(png|jpe?g|gif|webp|avif)$/i.test(a.name),
    })),
    embeds: (message.embeds ?? []).map(e => ({ title: e.title ?? null, description: e.description ?? null,
      color: e.color ?? null, imageUrl: e.image?.url ?? null })),
    stickers: Array.from(message.stickers?.values() ?? [], s => ({ name: s.name })),
  };
}

export function noteItem(note: TicketNote, mentions: string[] = []) {
  const timestamp = Date.parse(note.created_at.replace(" ", "T") + "Z");
  return { kind: "note" as const, mentions, id: note.id, author: note.author_name, content: note.content,
    authorId: note.author_id, authorName: note.author_name, canEdit: true, timestamp,
    createdAt: new Date(timestamp).toISOString(), editedAt: note.updated_at };
}

type Update<T extends { kind: string }> = Omit<T, "kind"> & { kind: `${T["kind"]}_update` };
export type InboxEvent = ReturnType<typeof messageItem | typeof noteItem>
  | Update<ReturnType<typeof messageItem>> | Update<ReturnType<typeof noteItem>>
  | { kind: "metadata" }
  | { kind: "status"; status: "open" | "closed"; claimed_by: string | null };
type Key = `${string}:${number}`;
export const inboxBus = new EventEmitter<Record<Key, [InboxEvent]>>();
export function publish(ticket: Ticket, event: InboxEvent) {
  inboxBus.emit(`${ticket.guild_id}:${ticket.id}`, event);
}

export const activeStreams = new Set<() => void>();
export function stopInboxStreams() {
  for (const finish of activeStreams) finish();
}
