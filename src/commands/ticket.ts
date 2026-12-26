import {
  MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder,
} from "discord.js";
import { handleTicket } from "../interactions/tickets.js";
import { PanelAppearanceError, publishPanel } from "../services/panels.js";
import type { Command } from "./index.js";

export const ticket: Command = {
  data: new SlashCommandBuilder().setName("ticket").setDescription("Manage support tickets")
    .addSubcommand(sub => sub.setName("panel").setDescription("Post a support panel")
      .addStringOption(o => o.setName("layout").setDescription("Panel layout")
        .addChoices({ name: "Buttons", value: "buttons" }, { name: "Dropdown", value: "select" }))
      .addStringOption(o => o.setName("title").setDescription("Panel title").setMaxLength(256))
      .addStringOption(o => o.setName("description").setDescription("Panel description").setMaxLength(4096))
      .addStringOption(o => o.setName("color").setDescription("Accent color, e.g. #f4b942").setMaxLength(7))
      .addStringOption(o => o.setName("footer").setDescription("Footer text").setMaxLength(2048))
      .addStringOption(o => o.setName("thumbnail").setDescription("HTTPS thumbnail URL").setMaxLength(2048))
      .addStringOption(o => o.setName("banner").setDescription("HTTPS banner URL").setMaxLength(2048)))
    .addSubcommand(sub => sub.setName("add").setDescription("Invite someone to this ticket")
      .addUserOption(o => o.setName("user").setDescription("Member to invite").setRequired(true)))
    .addSubcommand(sub => sub.setName("remove").setDescription("Remove someone from this ticket")
      .addUserOption(o => o.setName("user").setDescription("Member to remove").setRequired(true)))
    .addSubcommand(sub => sub.setName("close").setDescription("Archive and close this ticket")
      .addStringOption(o => o.setName("reason").setDescription("Reason for closing").setMaxLength(1024))),
  async execute(i, store) {
    if (i.options.getSubcommand() !== "panel") return handleTicket(i, store);
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!i.inCachedGuild() || !i.memberPermissions.has(PermissionFlagsBits.ManageChannels)
        || !i.channel?.isSendable()) {
      await i.editReply("You need Manage Channels to post a panel in a server text channel.");
      return;
    }
    const types = store.ticketTypes.list(i.guildId);
    if (!types.length || !store.settings.get(i.guildId)?.ticket_log_channel_id) {
      await i.editReply("Have an administrator run /setup tickets first.");
      return;
    }
    if (types.length > 25) {
      await i.editReply("A panel supports at most 25 ticket types.");
      return;
    }
    try {
      await publishPanel({
        guild: i.guild, channelId: i.channelId,
        title: i.options.getString("title")?.trim() || "Support desk",
        description: i.options.getString("description")?.trim() || "Open a private ticket to speak with our team.",
        layout: i.options.getString("layout") === "select" ? "select" : "buttons",
        appearance: {
          color: i.options.getString("color")?.trim() || undefined,
          footer: i.options.getString("footer")?.trim() || undefined,
          thumbnail: i.options.getString("thumbnail")?.trim() || undefined,
          image: i.options.getString("banner")?.trim() || undefined,
        },
        typeIds: types.map(type => type.id),
      }, store);
    } catch (error) {
      if (!(error instanceof PanelAppearanceError)) throw error;
      await i.editReply(error.message);
      return;
    }
    await i.editReply("Panel posted.");
  },
};
