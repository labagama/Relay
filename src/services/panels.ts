import { panelEmoji } from "./ticketEmoji.js";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, type Guild,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} from "discord.js";
import type { createRepositories } from "../db/repositories.js";
import type { TicketPanel } from "../db/panels.js";

interface PanelRequest {
  guild: Guild;
  channelId: string;
  title: string;
  description: string;
  layout: TicketPanel["layout"];
  typeIds: number[];
}

export async function publishPanel(
  { guild, channelId, title, description, layout, typeIds }: PanelRequest,
  store: Pick<ReturnType<typeof createRepositories>, "ticketTypes" | "ticketPanels">,
) {
  if (!typeIds.length || typeIds.length > 25 || new Set(typeIds).size !== typeIds.length) {
    throw new Error("Choose 1–25 distinct ticket types.");
  }
  const types = typeIds.map(id => {
    const type = store.ticketTypes.get(guild.id, id);
    if (!type) throw new Error("Unknown ticket type.");
    return { ...type, emoji: panelEmoji(type.emoji, type.name) };
  });
  const components = [];
  if (layout === "select") {
    const menu = new StringSelectMenuBuilder().setCustomId("ticket:select").setPlaceholder("Choose a ticket type");
    for (const type of types) {
      const option = new StringSelectMenuOptionBuilder().setLabel(type.name.slice(0, 100)).setValue(String(type.id));
      if (type.description) option.setDescription(type.description.slice(0, 100));
      if (type.emoji) option.setEmoji(type.emoji);
      menu.addOptions(option);
    }
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
  } else {
    for (let start = 0; start < types.length; start += 5) {
      const row = new ActionRowBuilder<ButtonBuilder>();
      for (const type of types.slice(start, start + 5)) {
        const button = new ButtonBuilder().setCustomId(`ticket:open:${type.id}`)
          .setLabel(type.name.slice(0, 80)).setStyle(ButtonStyle[type.button_style]);
        if (type.emoji) button.setEmoji(type.emoji);
        row.addComponents(button);
      }
      components.push(row);
    }
  }
  const channel = await guild.channels.fetch(channelId);
  if (!channel?.isSendable()) throw new Error("Choose a channel that accepts messages.");
  const message = await channel.send({
    embeds: [new EmbedBuilder().setColor(0x111114).setTitle(title).setDescription(description)],
    components,
  });
  return store.ticketPanels.create({
    guild_id: guild.id, channel_id: channelId, message_id: message.id, title, description, layout, type_ids: typeIds,
  });
}
