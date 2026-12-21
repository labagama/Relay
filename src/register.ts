import { REST, Routes } from "discord.js";
import { commands } from "./commands/index.js";
import { config } from "./config.js";

const { token, clientId, devGuildId } = config;
const route = devGuildId
  ? Routes.applicationGuildCommands(clientId, devGuildId)
  : Routes.applicationCommands(clientId);

try {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(route, { body: commands.map(command => command.data.toJSON()) });
  console.log(`Registered ${commands.size} command(s) ${devGuildId ? "in the development guild" : "globally"}.`);
} catch {
  console.error("Command registration failed. Check Discord credentials and guild access.");
  process.exitCode = 1;
}
