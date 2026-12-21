import { escapeMarkdown, MessageFlags, PermissionFlagsBits, type ButtonInteraction } from "discord.js";
import { actions, ruleFor, sendPostLink, updateTags, withTag } from "../services/forumAutomation.js";
import type { TicketStore } from "./tickets.js";

export async function handleForum(i: ButtonInteraction, store: TicketStore) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const match = /^forum:resolve:(\d+):([0-3])$/.exec(i.customId);
  if (!match || !i.inCachedGuild() || !i.channel?.isThread()) return i.editReply("Invalid forum action.");
  const thread = i.channel;
  const staff = store.settings.get(i.guildId)?.staff_role_id;
  if (!i.memberPermissions.has(PermissionFlagsBits.ManageThreads) &&
      !(staff && staff !== i.guildId && i.member.roles.cache.has(staff))) {
    return i.editReply("Only staff can resolve posts.");
  }
  const rule = ruleFor(store, thread);
  const buttons = rule && rule.id === Number(match[1]) ? actions(rule) : [];
  const action = buttons[Number(match[2])];
  if (!action) return i.editReply("This action is no longer available.");
  if (action.tagId) {
    const tag = action.tagId;
    await updateTags(thread, tags => withTag(tags.filter(id => !buttons.some(b => b.tagId === id)),
      tag, id => id === rule?.upvote_tag_id));
  }
  await thread.send({
    content: `Marked as ${escapeMarkdown(action.label)} by <@${i.user.id}>`,
    allowedMentions: { parse: [] },
  });
  let result = "Post updated.";
  const destination = action.forwardChannelId;
  if (destination && store.forumResolutionLinks.claim(thread.id, destination)) {
    try {
      await sendPostLink(thread, destination, `r${match[2]}:${thread.id}`,
        { name: "Status", value: escapeMarkdown(action.label) });
      result = `Post updated. Link sent to <#${destination}>.`;
    } catch {
      store.forumResolutionLinks.release(thread.id, destination);
      result = "Post updated, but the link could not be sent. Check the channel and bot permissions, then retry.";
    }
  }
  if (action.lock || action.archive) await thread.edit({
    locked: action.lock || undefined, archived: action.archive || undefined,
  });
  return i.editReply(result);
}
