import {
  type AutocompleteInteraction, type ChatInputCommandInteraction, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder,
} from "discord.js";
import type { Ticket } from "../db/repositories.js";
import type { TicketStore } from "../interactions/tickets.js";
import type { Command } from "./index.js";

export function renderMacro(content: string, ticket: Pick<Ticket, "opener_id" | "id" | "channel_id">, staff: string) {
  const values = {
    user: `<@${ticket.opener_id}>`, ticket_id: `#${ticket.id}`,
    channel: `<#${ticket.channel_id}>`, staff: `<@${staff}>`,
  };
  return content.replace(/\{(user|ticket_id|channel|staff)\}/g, (_, key: keyof typeof values) => values[key]);
}

function staffTicket(i: ChatInputCommandInteraction | AutocompleteInteraction, store: TicketStore) {
  if (!i.inCachedGuild()) return;
  const ticket = store.tickets.get(i.channelId);
  if (ticket?.status !== "open" || ticket.guild_id !== i.guildId) return;
  const type = ticket.ticket_type_id ? store.ticketTypes.get(i.guildId, ticket.ticket_type_id) : undefined;
  const role = type?.staff_role_id ?? store.settings.get(i.guildId)?.staff_role_id;
  if (i.memberPermissions.has(PermissionFlagsBits.ManageChannels)
      || (role && role !== i.guildId && i.member.roles.cache.has(role))) return ticket;
}

export const macro: Command = {
  data: new SlashCommandBuilder().setName("r").setDescription("Send a saved reply in this ticket")
    .addStringOption(option => option.setName("name").setDescription("Saved reply").setRequired(true).setAutocomplete(true)),
  async autocomplete(i, store) {
    const ticket = staffTicket(i, store);
    const query = i.options.getFocused().toLowerCase();
    await i.respond(ticket ? store.ticketMacros.list(ticket.guild_id)
      .filter(m => m.name.includes(query)).slice(0, 25).map(({ name }) => ({ name, value: name })) : []);
  },
  async execute(i, store) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const ticket = staffTicket(i, store);
    if (!ticket || !i.inCachedGuild() || !i.channel?.isSendable()) {
      await i.editReply("Only staff can send saved replies in open tickets.");
      return;
    }
    const name = i.options.getString("name", true);
    const reply = store.ticketMacros.list(ticket.guild_id).find(m => m.name === name);
    if (!reply) {
      await i.editReply("That saved reply is unavailable.");
      return;
    }
    const content = renderMacro(reply.content, ticket, i.user.id);
    if (content.length > 1900) {
      await i.editReply("The expanded reply exceeds 1,900 characters.");
      return;
    }
    const channel = i.channel;
    await store.run(i, ticket.channel_id, async () => {
      const sent = await channel.send({ content: `**@${i.user.tag}** (Staff)\n${content}`, allowedMentions: { parse: [] } });
      store.tickets.recordMessage(ticket.guild_id, ticket.channel_id, "staff:" + i.user.id,
        new Date(sent.createdTimestamp).toISOString());
      await i.editReply("Reply sent.");
    });
  },
};
