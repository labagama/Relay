import { setTimeout as delay } from "node:timers/promises";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder,
  type Client, type Message, type PartialMessage, type MessageReaction, type PartialMessageReaction, type ThreadChannel,
} from "discord.js";
import type { ForumRule } from "../db/v3.js";
import type { TicketStore } from "../interactions/tickets.js";

export interface Resolution {
  label: string;
  tagId: string | null;
  forwardChannelId?: string | null;
  lock: boolean;
  archive: boolean;
  style: "Primary" | "Secondary" | "Success" | "Danger";
}

export function normalizeEmoji(value: string) {
  const emoji = value.trim();
  return /^<a?:\w+:(\d+)>$/.exec(emoji)?.[1] ?? emoji.normalize("NFC").replace(/[\uFE0E\uFE0F]/g, "");
}

export function withTag(tags: string[], tag: string, preserve: (id: string) => boolean = () => false) {
  if (tags.includes(tag)) return tags.slice(0, 5);
  if (tags.length < 5) return [...tags, tag];
  const replace = tags.findLastIndex(id => !preserve(id));
  return replace < 0 ? tags : [...tags.toSpliced(replace, 1), tag];
}

export function ruleFor(store: TicketStore, thread: ThreadChannel) {
  if (thread.parent?.type !== ChannelType.GuildForum || !store.servers.approved(thread.guildId)) return;
  return store.forumRules.list(thread.guildId).find(r => r.enabled && r.channel_id === thread.parentId);
}

export function actions(rule: ForumRule): Resolution[] {
  return JSON.parse(rule.resolution_buttons_json).slice(0, 4);
}

function reactions(rule: ForumRule): string[] {
  return JSON.parse(rule.auto_reactions_json).slice(0, 5);
}

export async function newPost(store: TicketStore, thread: ThreadChannel) {
  const rule = ruleFor(store, thread);
  if (!rule) return;
  const starter = await thread.fetchStarterMessage().catch(() => null)
    ?? await delay(750).then(() => thread.fetchStarterMessage());
  if (!starter) return;
  for (const emoji of reactions(rule)) {
    await starter.react(emoji).catch(() => console.warn("Could not add forum reaction."));
  }
  const buttons = actions(rule).map((action, index) => new ButtonBuilder()
    .setCustomId(`forum:resolve:${rule.id}:${index}`).setLabel(action.label).setStyle(ButtonStyle[action.style]));
  if (buttons.length) await thread.send({
    content: "Staff controls", components: [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)],
  });
}

// Discord replaces the entire tag list on edit. Serialize changes for each post.
const tagEdits = new Map<string, Promise<void>>();

export async function updateTags(thread: ThreadChannel, change: (tags: string[]) => string[]) {
  const prior = tagEdits.get(thread.id);
  const edit = (prior ?? Promise.resolve()).catch(() => {}).then(async () => {
    const tags = change(thread.appliedTags);
    if (tags !== thread.appliedTags) await thread.setAppliedTags(tags);
  });
  tagEdits.set(thread.id, edit);
  try {
    await edit;
  } finally {
    if (tagEdits.get(thread.id) === edit) tagEdits.delete(thread.id);
  }
}

export async function sendPostLink(thread: ThreadChannel, channelId: string, nonce: string,
  field: { name: string; value: string }) {
  const target = thread.guild.channels.cache.get(channelId);
  if (target?.type !== ChannelType.GuildText) throw new Error("Forum forwarding channel unavailable.");
  const embed = new EmbedBuilder().setTitle(thread.name).setURL(thread.url)
    .addFields({ name: "Author", value: thread.ownerId ? `<@${thread.ownerId}>` : "Unknown", inline: true },
      { ...field, inline: true });
  const link = new ButtonBuilder().setLabel("View post").setStyle(ButtonStyle.Link).setURL(thread.url);
  await target.send({ embeds: [embed], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(link)],
    allowedMentions: { parse: [] }, nonce, enforceNonce: true });
}

type Reaction = MessageReaction | PartialMessageReaction;

export async function onReactionRemoved(store: TicketStore, message: Message | PartialMessage,
  reaction?: Reaction, cleared = false) {
  const thread = message.channel;
  if (!thread?.isThread() || message.id !== thread.id) return;
  const rule = ruleFor(store, thread);
  const tag = rule?.upvote_tag_id;
  if (!tag || !rule.upvote_emoji || rule.upvote_threshold <= 0 ||
      actions(rule).some(action => action.tagId === tag)) return;
  if (reaction && normalizeEmoji(reaction.emoji.id ?? reaction.emoji.name ?? "") !== normalizeEmoji(rule.upvote_emoji)) return;
  if (reaction && !cleared) {
    if (reaction.partial) await reaction.fetch();
    if (reaction.count === null || reaction.count >= rule.upvote_threshold) return;
  }
  await updateTags(thread, tags => tags.includes(tag) ? tags.filter(id => id !== tag) : tags);
}

export async function onReaction(store: TicketStore, reaction: Reaction,
  user: { id: string; bot: boolean }) {
  const thread = reaction.message.channel;
  if (user.bot || !thread?.isThread() || reaction.message.id !== thread.id) return;
  const rule = ruleFor(store, thread);
  if (!rule) return;
  if (reaction.partial) await reaction.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  const emoji = normalizeEmoji(reaction.emoji.id ?? reaction.emoji.name ?? "");
  if (rule.restrict_starter_reactions && !reactions(rule).some(e => normalizeEmoji(e) === emoji)) {
    await reaction.users.remove(user.id).catch(() => console.warn("Could not remove forum reaction."));
    return;
  }
  const count = reaction.count ?? 0;
  if (!rule.upvote_emoji || normalizeEmoji(rule.upvote_emoji) !== emoji ||
      rule.upvote_threshold <= 0 || count < rule.upvote_threshold ||
      (!rule.upvote_tag_id && !rule.upvote_forward_channel_id)) return;

  const tag = rule.upvote_tag_id;
  if (tag) {
    const buttons = actions(rule);
    await updateTags(thread, tags => tags.includes(tag) ? tags :
      withTag(tags, tag, id => buttons.some(button => button.tagId === id))).catch(error => {
      if (!rule.upvote_forward_channel_id) throw error;
      console.warn("Could not apply forum upvote tag.");
    });
  }
  if (!rule.upvote_forward_channel_id || !store.forumTriggeredPosts.record(thread.guildId, thread.id)) return;
  try {
    await sendPostLink(thread, rule.upvote_forward_channel_id, `vote:${thread.id}`,
      { name: "Votes", value: String(count) });
  } catch (error) {
    // Keep the guard during the send, but allow a later vote to retry a failed delivery.
    store.forumTriggeredPosts.release(thread.guildId, thread.id);
    throw error;
  }
}

export function registerForums(client: Client, store: TicketStore, run: (work: () => Promise<void>) => void) {
  client.on("threadCreate", (thread, newlyCreated) => {
    if (newlyCreated) run(() => newPost(store, thread).catch(() => console.warn("Forum post setup failed.")));
  });
  const removed = (message: Message | PartialMessage, reaction?: Reaction, cleared = false) =>
    run(() => onReactionRemoved(store, message, reaction, cleared)
      .catch(() => console.warn("Forum reaction removal failed.")));
  client.on("messageReactionRemove", reaction => removed(reaction.message, reaction));
  client.on("messageReactionRemoveEmoji", reaction => removed(reaction.message, reaction, true));
  client.on("messageReactionRemoveAll", message => removed(message));
  client.on("messageReactionAdd", (reaction, user) => {
    run(() => onReaction(store, reaction, user).catch(() => console.warn("Forum reaction handling failed.")));
  });
}
