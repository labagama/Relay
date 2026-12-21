import { MessageFlags, PermissionsBitField, type ChatInputCommandInteraction } from "discord.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { commands } from "../src/commands/index.js";
import { openDatabase } from "../src/db/index.js";
import { createTicketStore } from "../src/interactions/tickets.js";

const help = commands.get("help")!;

function fixture(dashboardEnabled = true) {
  const db = openDatabase(":memory:");
  onTestFinished(() => db.close());
  const store = createTicketStore(db, { dataDir: ".", publicUrl: "https://relay.example", dashboardEnabled });
  async function ask(topic: string | null = null, manager = false) {
    const deferReply = vi.fn();
    const editReply = vi.fn();
    await help.execute({
      guildId: "guild",
      memberPermissions: new PermissionsBitField(manager ? "ManageGuild" : []),
      options: { getString: () => topic }, deferReply, editReply,
    } as unknown as ChatInputCommandInteraction, store);
    expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    const { embeds, components } = editReply.mock.calls[0][0];
    return { text: JSON.stringify(embeds), components: JSON.stringify(components) };
  }
  return { ask, store };
}

it("registers an optional guide and renders each topic privately", async () => {
  expect(help.data.toJSON().options?.[0]).toMatchObject({ name: "topic", required: false });
  const { ask } = fixture();
  for (const [topic, instruction] of Object.entries({
    tickets: "/setup tickets", roles: "/roles panel", monitors: "/status setup", forums: "auto-reaction",
  })) {
    expect((await ask(topic)).text).toContain(instruction);
  }
  expect((await ask()).components).toContain("https://relay.example");
});

it("omits the dashboard link when only transcripts are configured", async () => {
  const { ask } = fixture(false);
  const reply = await ask("forums");
  expect(reply.components).toBe("[]");
  expect(reply.text).toContain("DISCORD_CLIENT_SECRET");
});

it("suggests the next ticket step only to managers of the current server", async () => {
  const { store, ask } = fixture();
  const settings = { ticket_category_id: "category", ticket_log_channel_id: "private", staff_role_id: "staff" };
  store.settings.upsert({ ...settings, guild_id: "other" });
  expect((await ask(null, true)).text).toContain("Start with a private log");
  store.settings.upsert({ ...settings, guild_id: "guild" });
  expect((await ask()).text).not.toContain("Ticket settings saved");
  expect((await ask(null, true)).text).toContain("/ticket panel");
  store.ticketPanels.create({ guild_id: "guild", channel_id: "support", message_id: "message",
    title: "Support", description: "Help", layout: "buttons", type_ids: [store.ticketTypes.list("guild")[0].id] });
  expect((await ask(null, true)).text).toContain("Open a test ticket");
});
