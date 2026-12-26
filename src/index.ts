import { maintainSearch } from "./services/transcriptSearch.js";
import { registerForums } from "./services/forumAutomation.js";
import { handleForum } from "./interactions/forum.js";
import { messageItem, publish, stopInboxStreams } from "./services/inboxBus.js";
import { recordTicketMessage, startTicketSla } from "./services/ticketSla.js";
import { serve } from "@hono/node-server";
import { createApp } from "./web/server.js";
import { handleRole } from "./interactions/roles.js";
import { registerServer } from "./services/ownerAlerts.js";
import { startMonitorPoller } from "./services/monitorPoller.js";
import { createTicketStore, handleTicket } from "./interactions/tickets.js";
import { Client, Events, GatewayIntentBits, MessageFlags, Partials, Routes } from "discord.js";
import { commands } from "./commands/index.js";
import { config } from "./config.js";
import { openDatabase } from "./db/index.js";

const db = openDatabase(config.dataDir);
const store = createTicketStore(db, { ...config, dashboardEnabled: !!config.clientSecret });
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions],
  partials: [Partials.Message, Partials.Reaction, Partials.Channel, Partials.User],
});

const shutdownController = new AbortController();
const { signal } = shutdownController;
const activeTasks = new Set<Promise<void>>();
function runDiscordTask(work: () => Promise<void>) {
  if (signal.aborted) return;
  const task = work().catch(error => {
    console.error("Discord operation failed.", error instanceof Error ? error.message : "Unknown error");
  });
  activeTasks.add(task);
  void task.then(() => activeTasks.delete(task));
}

runDiscordTask(() => maintainSearch(db, config.dataDir, signal));
registerForums(client, store, runDiscordTask);
client.on(Events.MessageCreate, message => {
  if (signal.aborted || !message.guildId) return;
  const ticket = store.tickets.get(message.channelId);
  if (ticket?.status !== "open" || ticket.guild_id !== message.guildId) return;
  recordTicketMessage(store, message);
  publish(ticket, messageItem(message, ticket.opener_id));
});
client.on(Events.MessageUpdate, (_, message) => {
  if (signal.aborted || !message.guildId) return;
  const ticket = store.tickets.get(message.channelId);
  if (ticket?.status !== "open" || ticket.guild_id !== message.guildId) return;
  runDiscordTask(async () => {
    const full = message.partial ? await message.fetch() : message;
    if (signal.aborted || store.tickets.get(message.channelId)?.status !== "open") return;
    publish(ticket, { ...messageItem(full, ticket.opener_id), kind: "message_update" });
  });
});
let stopSla: (() => Promise<void>) | undefined;

let stopPolling: (() => Promise<void>) | undefined;
client.on(Events.GuildCreate, guild => runDiscordTask(() => registerServer(client, store, guild, config.ownerIds)));
client.once(Events.ClientReady, ready => runDiscordTask(async () => {
  for (const guild of ready.guilds.cache.values()) runDiscordTask(() => registerServer(client, store, guild, config.ownerIds));
  stopSla = startTicketSla(ready, store);
  stopPolling = startMonitorPoller(client, store.uptimeMonitors, config.statusPollSeconds, store.servers.approved);
  console.log("Relay is ready.");
  if (config.autoRegisterCommands) {
    try {
      const route = config.devGuildId
        ? Routes.applicationGuildCommands(config.clientId, config.devGuildId)
        : Routes.applicationCommands(config.clientId);
      await client.rest.put(route, { body: commands.map(command => command.data.toJSON()) });
    } catch (error) {
      console.warn("Command registration failed. Check Discord credentials and guild access.", error instanceof Error ? error.message : "Unknown error");
    }
  }
}));
client.on(Events.InteractionCreate, interaction => runDiscordTask(async () => {
  const approved = !interaction.guildId || store.servers.approved(interaction.guildId);
  if (interaction.isAutocomplete()) {
    if (!approved) return void await interaction.respond([]).catch(() => {});
    await commands.get(interaction.commandName)?.autocomplete?.(interaction, store)
      .catch(() => console.warn("Autocomplete failed."));
    return;
  }
  if (!interaction.isChatInputCommand() && !interaction.isButton()
      && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
  try {
    if (!approved) {
      await interaction.reply({ content: "Relay is waiting for its owner to approve this server.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.isChatInputCommand()) {
      await commands.get(interaction.commandName)?.execute(interaction, store);
    } else if (interaction.isButton() && interaction.customId.startsWith("forum:resolve:")) {
      await handleForum(interaction, store);
    } else if (interaction.customId.startsWith("ticket:")) {
      await handleTicket(interaction, store);
    } else if (interaction.isButton() && interaction.customId.startsWith("role:toggle:")) {
      await handleRole(interaction, store.selfRoles);
    }
  } catch (error) {
    console.error("Interaction failed.", error instanceof Error ? error.message : "Unknown error");
    if (interaction.deferred && !interaction.replied) {
      await interaction.editReply("Action failed. Check Relay’s permissions and settings.").catch(() => {});
    }
  }
}));

const server = serve({ fetch: createApp(client, db, config, signal).fetch, port: config.port });
server.on("error", error => {
  console.error("HTTP server failed.", error.message);
  process.exitCode = 1;
  void shutdown();
});
async function shutdown() {
  if (signal.aborted) return;
  shutdownController.abort();
  try {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    stopInboxStreams();
    await Promise.all([closed, stopPolling?.(), stopSla?.(), ...activeTasks]);
    await client.destroy();
  } catch {
    console.error("Discord client shutdown failed.");
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  await client.login(config.token);
} catch {
  if (!signal.aborted) {
    console.error("Discord login failed. Check DISCORD_TOKEN and network access.");
    process.exitCode = 1;
    await shutdown();
  }
}
