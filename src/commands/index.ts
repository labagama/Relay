import { help } from "./help.js";
import { macro } from "./macro.js";
import type { AutocompleteInteraction } from "discord.js";
import { roles } from "./roles.js";
import { status } from "./status.js";
import { setup } from "./setup.js";
import { ticket } from "./ticket.js";
import type { TicketStore } from "../interactions/tickets.js";
import {
  type ChatInputCommandInteraction,
  Collection,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";

export interface Command {
  data: Pick<SlashCommandBuilder, "name" | "toJSON">;
  autocomplete?(interaction: AutocompleteInteraction, store: TicketStore): Promise<void>;
  execute(interaction: ChatInputCommandInteraction, store: TicketStore): Promise<void>;
}

const ping: Command = {
  data: new SlashCommandBuilder().setName("ping").setDescription("Check whether Relay is responding"),
  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply("Pong!");
  },
};

export const commands = new Collection<string, Command>();
commands.set(help.data.name, help);
commands.set(ping.data.name, ping);
commands.set(setup.data.name, setup);
commands.set(ticket.data.name, ticket);
commands.set(status.data.name, status);
commands.set(roles.data.name, roles);
commands.set(macro.data.name, macro);
