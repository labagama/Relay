import { panelEmoji } from "./ticketEmoji.js";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, type Guild,
  StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} from "discord.js";
import type { createRepositories } from "../db/repositories.js";
import type { PanelAppearance, TicketPanel } from "../db/panels.js";

interface PanelRequest {
  guild: Guild;
  channelId: string;
  title: string;
  description: string;
  layout: TicketPanel["layout"];
  typeIds: number[];
  appearance?: PanelAppearance;
}

export class PanelAppearanceError extends Error {}

export function panelEmbed(title: string, description: string, appearance: PanelAppearance) {
  const { color = "#111114", footer, thumbnail, image } = appearance;
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new PanelAppearanceError("Use a hex color like #f5a524.");
  const embed = new EmbedBuilder().setColor(parseInt(color.slice(1), 16)).setTitle(title).setDescription(description);
  if (footer) embed.setFooter({ text: footer });
  if (embed.length > 6000) throw new PanelAppearanceError("Keep title, description and footer within 6000 characters.");
  for (const url of [thumbnail, image]) {
    if (url && (!/^https:\/\//i.test(url) || !URL.canParse(url)))
      throw new PanelAppearanceError("Use HTTPS image URLs.");
  }
  if (thumbnail) embed.setThumbnail(thumbnail);
  if (image) embed.setImage(image);
  return embed;
}

export async function publishPanel(
  { guild, channelId, title, description, layout, typeIds, appearance = {} }: PanelRequest,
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
  const embed = panelEmbed(title, description, appearance);
  const channel = await guild.channels.fetch(channelId);
  if (!channel?.isSendable()) throw new Error("Choose a channel that accepts messages.");
  const message = await channel.send({
    embeds: [embed],
    components,
  });
  return store.ticketPanels.create({
    guild_id: guild.id, channel_id: channelId, message_id: message.id, title, description, layout, appearance, type_ids: typeIds,
  });
}
