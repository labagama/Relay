import { ButtonStyle, ChannelType, PermissionFlagsBits } from "discord.js";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { handleForum } from "../src/interactions/forum.js";
import { createTicketStore } from "../src/interactions/tickets.js";
import { newPost, normalizeEmoji, onReaction, onReactionRemoved, withTag } from "../src/services/forumAutomation.js";
import { registerApi } from "../src/web/api.js";
import type { WebEnv } from "../src/web/auth.js";

const custom = "123456789012345678";
const user = { id: "staff", bot: false };
const button = { label: "Solved", tagId: "done", lock: true, archive: true, style: "Success" };
const config = {
  channel_id: "forum", auto_reactions: ["❤️", `<:vote:${custom}>`], restrict_starter_reactions: true,
  resolution_buttons: [button, { label: "Open", tagId: "open" }],
  upvote_emoji: custom, upvote_threshold: 3, upvote_tag_id: "popular", upvote_forward_channel_id: "target",
};

function setup() {
  const db = openDatabase(":memory:");
  const store = createTicketStore(db);
  const forum = { id: "forum", name: "Ideas", type: ChannelType.GuildForum,
    availableTags: ["done", "open", "popular"].map(id => ({ id, name: id, emoji: null })) };
  const target = { id: "target", type: ChannelType.GuildText, send: vi.fn(async () => {}),
    permissionsFor: () => ({ has: () => true }) };
  const guild = { id: "g", channels: { cache: new Map<string, unknown>([["forum", forum], ["target", target]]) },
    roles: { cache: new Map() } };
  const starter = { react: vi.fn(async () => {}) };
  const thread = {
    id: "post", name: "Idea", ownerId: "author", url: "https://discord.com/channels/1/2",
    guild, guildId: guild.id, parent: forum, parentId: forum.id, isThread: () => true,
    appliedTags: ["a", "open", "b", "c", "d"], setAppliedTags: vi.fn(async (tags: string[]) => { thread.appliedTags = tags; }),
    fetchStarterMessage: vi.fn(async () => starter), send: vi.fn(async () => {}), edit: vi.fn(async () => {}),
  };
  const reaction = {
    message: { id: "post", channel: thread, partial: true, fetch: vi.fn(async () => {}) },
    partial: true, fetch: vi.fn(async () => {}), emoji: { id: custom as string | null, name: "renamed" },
    count: 3, users: { remove: vi.fn(async () => {}) },
  };
  const app = new Hono<WebEnv>();
  app.use("*", async (c, next) => {
    c.set("guild", guild as unknown as WebEnv["Variables"]["guild"]);
    await next();
  });
  registerApi(app, db, store);
  const request = (method = "GET", data?: object, path = "forum-rules") =>
    app.request("/api/guilds/g/" + path, { method, body: JSON.stringify(data) });
  return { db, store, forum, thread, starter, target, request, reaction,
    react: () => onReaction(store, reaction as never, user) };
}

let ctx: ReturnType<typeof setup>;
beforeEach(async () => {
  ctx = setup();
  expect((await ctx.request("POST", config)).status).toBe(201);
});
afterEach(() => { ctx.db.close(); });

it("matches Unicode variants and custom emoji by ID, preserving skin tones", () => {
  expect(normalizeEmoji(" ❤️ ")).toBe("❤");
  expect(normalizeEmoji("👍🏽")).not.toBe(normalizeEmoji("👍"));
  expect(normalizeEmoji(`<a:vote:${custom}>`)).toBe(custom);
});

it("keeps up to five tags without duplicating existing tags", () => {
  const tags = ["a", "b", "c", "d", "e"];
  expect(withTag(tags, "e")).toEqual(tags);
  expect(withTag(tags, "new")).toEqual(["a", "b", "c", "d", "new"]);
  expect(withTag(["a"], "b")).toEqual(["a", "b"]);
});

it("ignores replies and bots, hydrates partials and removes only unapproved reactions", async () => {
  const { reaction, react, store } = ctx;
  await onReaction(store, reaction as never, { ...user, bot: true });
  reaction.message.id = "reply";
  await react();
  expect(reaction.fetch).not.toHaveBeenCalled();
  reaction.message.id = "post";
  reaction.emoji = { id: null, name: "❤" };
  await react();
  expect(reaction.fetch).toHaveBeenCalledOnce();
  expect(reaction.message.fetch).toHaveBeenCalledOnce();
  expect(reaction.users.remove).not.toHaveBeenCalled();
  reaction.emoji.name = "👎";
  await react();
  expect(reaction.users.remove).toHaveBeenCalledWith(user.id);
});

it("records before forwarding and deduplicates concurrent and later threshold events", async () => {
  const { reaction, react, target, thread, db } = ctx;
  reaction.count = 2;
  await react();
  expect(target.send).not.toHaveBeenCalled();
  reaction.count = 3;
  await Promise.all([react(), react()]);
  await onReaction(createTicketStore(db), reaction as never, user);
  expect(thread.setAppliedTags).toHaveBeenCalledExactlyOnceWith(["a", "open", "b", "c", "popular"]);
  expect(target.send).toHaveBeenCalledOnce();
  expect(reaction.users.remove).not.toHaveBeenCalled();
});

it("retries a failed forum forward on the next vote and deduplicates successful delivery", async () => {
  const { react, target, db, reaction } = ctx;
  target.send.mockRejectedValueOnce(new Error("Cannot send"));
  await expect(react()).rejects.toThrow("Cannot send");
  await Promise.all([react(), react()]);
  await onReaction(createTicketStore(db), reaction as never, user);
  expect(target.send).toHaveBeenCalledTimes(2);
  expect(target.send).toHaveBeenLastCalledWith(expect.objectContaining({ nonce: "vote:post", enforceNonce: true }));
});

it("keeps a tag-only action retryable after a failed tag update", async () => {
  const { request, react, thread } = ctx;
  await request("PUT", { ...config, upvote_forward_channel_id: null }, "forum-rules/1");
  thread.setAppliedTags.mockRejectedValueOnce(new Error("Cannot tag"));
  await expect(react()).rejects.toThrow("Cannot tag");
  await react();
  await react();
  expect(thread.setAppliedTags).toHaveBeenCalledTimes(2);
});

it("retries the starter once and publishes deterministic staff controls", async () => {
  const { thread, starter, store } = ctx;
  thread.fetchStarterMessage.mockRejectedValueOnce(new Error("not ready"));
  await newPost(store, thread as never);
  expect(thread.fetchStarterMessage).toHaveBeenCalledTimes(2);
  expect(starter.react).toHaveBeenCalledTimes(2);
  expect(thread.send).toHaveBeenCalledWith(expect.objectContaining({
    components: [expect.objectContaining({ components: [
      expect.objectContaining({ data: expect.objectContaining({ custom_id: "forum:resolve:1:0", style: ButtonStyle.Success }) }),
      expect.anything(),
    ] })],
  }));
});

it("requires staff permission and swaps resolution tags before closing", async () => {
  const { thread, store } = ctx;
  const i = { channel: thread, guildId: "g", user, customId: "forum:resolve:1:0",
    inCachedGuild: () => true, deferReply: vi.fn(), editReply: vi.fn(), memberPermissions: { has: vi.fn(() => false) } };
  await handleForum(i as never, store);
  expect(thread.setAppliedTags).not.toHaveBeenCalled();
  expect(i.memberPermissions.has).toHaveBeenCalledWith(PermissionFlagsBits.ManageThreads);
  i.memberPermissions.has.mockReturnValue(true);
  await handleForum(i as never, store);
  expect(thread.setAppliedTags).toHaveBeenCalledWith(["a", "b", "c", "d", "done"]);
  expect(thread.send).toHaveBeenCalledWith(expect.objectContaining({ content: "Marked as Solved by <@staff>" }));
  expect(thread.edit).toHaveBeenCalledWith({ locked: true, archived: true });
});

it("resolves forum shortcodes before checking approved reactions and duplicates", async () => {
  const update = (auto_reactions: string[]) => ctx.request("PUT",
    { ...config, auto_reactions, upvote_emoji: ":WRENCH:" }, "forum-rules/1");
  expect((await update([":wrench:", "🔧"])).status).toBe(400);
  expect((await update(["🔧", ":unknown_code:"])).status).toBe(400);
  expect((await update([":wrench:", ":fire:"])).ok).toBe(true);
  expect(await (await ctx.request()).json()).toMatchObject([
    { auto_reactions: ["🔧", "🔥"], upvote_emoji: "🔧" },
  ]);
});

it("exposes real tags, validates rule limits and supports updates and deletion", async () => {
  const { request, forum } = ctx;
  expect(await (await request("GET", undefined, "resources")).json()).toMatchObject({
    forums: [{ id: forum.id, availableTags: forum.availableTags }],
  });
  expect((await request("POST", config)).status).toBe(400);
  const path = "forum-rules/1";
  for (const change of [{ upvote_tag_id: "foreign" }, { channel_id: "target" },
    { auto_reactions: ["😀", "🙂", "👍", "🔥", "❤️", custom] }, { resolution_buttons: Array(5).fill(button) },
    { upvote_threshold: -1 }, { upvote_forward_channel_id: "forum" }]) {
    expect((await request("PUT", { ...config, ...change }, path)).status).toBe(400);
  }
  expect((await request("PUT", { ...config, enabled: false }, path)).ok).toBe(true);
  await ctx.react();
  expect(ctx.reaction.fetch).not.toHaveBeenCalled();
  expect((await request("DELETE", undefined, path)).ok).toBe(true);
  expect(await (await request()).json()).toEqual([]);
});

it("removes only the vote tag below threshold and restores it without forwarding again", async () => {
  const { thread, reaction, react, target, db } = ctx;
  thread.appliedTags = ["done", "other"];
  await react();
  const store = createTicketStore(db);
  const remove = () => onReactionRemoved(store, reaction.message as never, reaction as never);
  await remove();
  expect(thread.appliedTags).toEqual(["done", "other", "popular"]);
  reaction.count = 2;
  reaction.emoji.id = "unrelated";
  await remove();
  expect(thread.appliedTags).toContain("popular");
  reaction.emoji.id = custom;
  await remove();
  expect(thread.appliedTags).toEqual(["done", "other"]);
  reaction.count = 3;
  await react();
  expect(thread.appliedTags).toEqual(["done", "other", "popular"]);
  expect(target.send).toHaveBeenCalledOnce();
});

it("handles clearing a single emoji or all reactions only on the starter", async () => {
  const { thread, reaction, store } = ctx;
  thread.appliedTags = ["popular", "done"];
  reaction.message.id = "reply";
  await onReactionRemoved(store, reaction.message as never);
  expect(thread.setAppliedTags).not.toHaveBeenCalled();
  reaction.message.id = thread.id;
  await onReactionRemoved(store, reaction.message as never, reaction as never, true);
  expect(thread.appliedTags).toEqual(["done"]);
  thread.appliedTags.push("popular");
  await onReactionRemoved(store, reaction.message as never);
  expect(thread.appliedTags).toEqual(["done"]);
});

it("validates the staff destination, retries failures and shares one post link across restarts", async () => {
  const { request, thread, target, store, db } = ctx;
  const save = (forwardChannelId: string) => request("PUT", { ...config,
    resolution_buttons: [{ label: "Approved", tagId: "done", forwardChannelId }] }, "forum-rules/1");
  expect((await save("forum")).status).toBe(400);
  expect((await save("foreign")).status).toBe(400);
  expect(await (await save("target")).json()).toMatchObject({
    resolution_buttons: [{ forwardChannelId: "target" }],
  });
  const i = { channel: thread, guildId: "g", user, customId: "forum:resolve:1:0",
    inCachedGuild: () => true, deferReply: vi.fn(), editReply: vi.fn(), memberPermissions: { has: () => true } };
  target.send.mockRejectedValueOnce(new Error("Missing permissions"));
  await handleForum(i as never, store);
  expect(i.editReply).toHaveBeenCalledWith(expect.stringContaining("could not be sent"));
  await handleForum(i as never, store);
  await handleForum(i as never, createTicketStore(db));
  expect(target.send).toHaveBeenCalledTimes(2);
  expect(target.send).toHaveBeenLastCalledWith(expect.objectContaining({
    embeds: [expect.objectContaining({ data: expect.objectContaining({ title: "Idea", url: thread.url }) })],
    components: [expect.objectContaining({ components: [
      expect.objectContaining({ data: expect.objectContaining({ style: ButtonStyle.Link, url: thread.url }) }),
    ] })],
  }));
});

it("keeps the staff tag in the last slot when adding the vote tag at Discord's cap", async () => {
  ctx.thread.appliedTags = ["a", "b", "c", "d", "done"];
  await ctx.react();
  expect(ctx.thread.appliedTags).toEqual(["a", "b", "c", "done", "popular"]);
});
