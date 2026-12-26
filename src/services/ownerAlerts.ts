import { escapeMarkdown, type Client, type Guild } from "discord.js";
import type { TicketStore } from "../interactions/tickets.js";

// Records a server the first time Relay sees it and tells the owners if it needs approval.
export async function registerServer(client: Client, store: TicketStore, guild: Pick<Guild, "id" | "name" | "memberCount">,
  ownerIds: readonly string[] = []) {
  if (!store.servers.join(guild.id).changes || store.servers.approved(guild.id)) return;
  const content = `**${escapeMarkdown(guild.name)}** (${guild.memberCount} members) added Relay and is waiting for approval.` +
    (store.publicUrl ? `\n${store.publicUrl}/admin` : "");
  await Promise.all(ownerIds.map(id => client.users.send(id, { content, allowedMentions: { parse: [] } })
    .catch(error => console.warn(`Could not message owner ${id} about a new server.`,
      error instanceof Error ? error.message : "Unknown error"))));
}
