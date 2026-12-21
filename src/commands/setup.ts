import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { isPrivateTicketLog } from "../interactions/tickets.js";
import type { Command } from "./index.js";

export const setup: Command = {
  data: new SlashCommandBuilder().setName("setup").setDescription("Configure Relay")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(sub => sub.setName("tickets").setDescription("Configure ticket channels and staff")
      .addChannelOption(o => o.setName("category").setDescription("Ticket category")
        .addChannelTypes(ChannelType.GuildCategory).setRequired(true))
      .addChannelOption(o => o.setName("log_channel").setDescription("Transcript log")
        .addChannelTypes(ChannelType.GuildText).setRequired(true))
      .addRoleOption(o => o.setName("staff_role").setDescription("Support team").setRequired(true))),
  async execute(i, { settings, tickets }) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!i.inCachedGuild() || !i.memberPermissions.has(PermissionFlagsBits.Administrator)) {
      await i.editReply("Only server administrators can configure tickets.");
      return;
    }
    const category = i.options.getChannel("category", true);
    const role = i.options.getRole("staff_role", true);
    const log = i.options.getChannel("log_channel", true);
    if (category.type !== ChannelType.GuildCategory || log.type !== ChannelType.GuildText) {
      await i.editReply("Choose a category and a text channel for ticket logs.");
      return;
    }
    if (role.id === i.guildId || !isPrivateTicketLog(i.guild, log, tickets)) {
      await i.editReply("Choose a dedicated staff role and a private log channel outside tickets. Hide the log from @everyone.");
      return;
    }
    settings.upsert({
      guild_id: i.guildId,
      ticket_category_id: category.id,
      ticket_log_channel_id: log.id,
      staff_role_id: role.id,
    });
    await i.editReply("Ticket settings saved.");
  },
};
