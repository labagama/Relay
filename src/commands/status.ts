import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { InvalidTarget, publishMonitor } from "../services/monitorPoller.js";
import type { Command } from "./index.js";

export const status: Command = {
  data: new SlashCommandBuilder().setName("status").setDescription("Manage uptime monitors")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand(sub => sub.setName("setup").setDescription("Post a live uptime monitor")
      .addStringOption(o => o.setName("address").setDescription("Public URL or game host:port").setMaxLength(2048).setRequired(true))
      .addStringOption(o => o.setName("type").setDescription("Monitor type (default Minecraft)").addChoices(
        { name: "HTTP", value: "http" }, { name: "Minecraft Java", value: "minecraft" }))
      .addStringOption(o => o.setName("name").setDescription("Display name").setMaxLength(256))
      .addIntegerOption(o => o.setName("expected_status").setDescription("HTTP status (default 200, 0 for any 2xx)").setMinValue(0).setMaxValue(599))
      .addChannelOption(o => o.setName("channel").setDescription("Status channel").addChannelTypes(ChannelType.GuildText))
      .addChannelOption(o => o.setName("alerts").setDescription("Outage and recovery channel").addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(sub => sub.setName("remove").setDescription("Stop a monitor")
      .addIntegerOption(o => o.setName("id").setDescription("Monitor ID (required for multiple monitors)").setMinValue(1))),
  async execute(i, { uptimeMonitors: monitors }) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!i.inCachedGuild() || !i.memberPermissions.has(PermissionFlagsBits.ManageChannels)) {
      await i.editReply("You need Manage Channels to configure status monitoring.");
      return;
    }
    if (i.options.getSubcommand() === "remove") {
      const rows = monitors.list(i.guildId);
      const id = i.options.getInteger("id") ?? (rows.length === 1 ? rows[0].id : null);
      if (id == null && rows.length > 1) {
        await i.editReply("Choose a monitor ID from Monitors & Roles.");
        return;
      }
      await i.editReply(id && monitors.remove(i.guildId, id) ? "Monitor removed." : "Monitor not found.");
      return;
    }
    const channel = i.options.getChannel("channel") ?? i.channel;
    const target = i.options.getString("address", true).trim();
    const type = i.options.getString("type") === "http" ? "http" : "minecraft";
    if (!channel?.isSendable() || !target || (type === "minecraft" && target.length > 256)) {
      await i.editReply("Choose a text channel and enter a valid target.");
      return;
    }
    try {
      const row = await publishMonitor(monitors, channel, {
        guild_id: i.guildId, type, target, name: i.options.getString("name")?.trim() || target.slice(0, 256),
        alert_channel_id: i.options.getChannel("alerts")?.id ?? null,
        expected_status: type === "http" ? i.options.getInteger("expected_status") ?? 200 : 200,
      });
      await i.editReply(`Monitor #${row.id} started in <#${channel.id}>.`);
    } catch (error) {
      if (!(error instanceof InvalidTarget)) throw error;
      await i.editReply(error.message);
    }
  },
};
