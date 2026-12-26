import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  PermissionFlagsBits, type Role, SlashCommandBuilder,
} from "discord.js";
import { canAssign } from "../interactions/roles.js";
import type { Command } from "./index.js";

const roleOptions = ["role1", "role2", "role3", "role4", "role5"];
export const roles: Command = {
  data: new SlashCommandBuilder().setName("roles").setDescription("Manage self-roles")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addSubcommand(sub => {
      sub.setName("panel").setDescription("Post a self-role panel")
        .addStringOption(o => o.setName("title").setDescription("Panel title").setMaxLength(256).setRequired(true));
      for (const name of roleOptions) {
        sub.addRoleOption(o => o.setName(name).setDescription("Self-assignable role").setRequired(name === "role1"));
      }
      return sub.addStringOption(o => o.setName("description").setDescription("Panel instructions").setMaxLength(4096));
    }),
  async execute(i, store) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!i.inCachedGuild() || !i.memberPermissions.has(PermissionFlagsBits.ManageRoles)) {
      await i.editReply("You need Manage Roles to post a role panel.");
      return;
    }
    if (!i.channel?.isSendable()) {
      await i.editReply("Choose a text channel for the panel.");
      return;
    }
    const selected = roleOptions.map(name => i.options.getRole(name)).filter((role): role is Role => !!role);
    if (new Set(selected.map(role => role.id)).size !== selected.length) {
      await i.editReply("Choose each role only once.");
      return;
    }
    for (const role of selected) {
      if (!canAssign(role)) {
        await i.editReply(`Relay cannot assign <@&${role.id}>. Check Manage Roles and place Relay above each ordinary role. Managed roles and @everyone are unavailable.`);
        return;
      }
      if (i.user.id !== i.guild.ownerId && i.member.roles.highest.comparePositionTo(role) <= 0) {
        await i.editReply("Choose roles below your highest role.");
        return;
      }
    }
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(selected.map(role =>
      new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(role.name.slice(0, 80))
        .setCustomId(`role:toggle:${role.id}`)));
    const embed = new EmbedBuilder().setColor(0xf4b942).setTitle(i.options.getString("title", true))
      .setDescription(i.options.getString("description") ?? "Select a role to add or remove it.");
    const payload = { embeds: [embed], components: [buttons] };
    const message = await i.channel.send(payload);
    store.selfRoles.savePanel(i.guild.id, i.channel.id, message.id, payload);
    await i.editReply("Role panel posted.");
  },
};
