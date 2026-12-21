import type { TicketStore } from "./tickets.js";
import { type ButtonInteraction, MessageFlags, type Role } from "discord.js";

export function canAssign(role: Role) {
  return role.id !== role.guild.id && role.editable;
}

export async function handleRole(i: ButtonInteraction, roles: TicketStore["selfRoles"]) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const id = /^role:toggle:(\d+)$/.exec(i.customId)?.[1];
  if (!id || !i.inCachedGuild()) {
    await i.editReply("This role button is unavailable.");
    return;
  }
  const role = i.guild.roles.cache.get(id);
  if (!role || !canAssign(role)) {
    await i.editReply("This role is unavailable. Ask staff to check Relay’s permissions and role order.");
    return;
  }
  const removing = i.member.roles.cache.has(id);
  const manager = i.member.roles;
  let warning;
  try {
    warning = await roles.change(i.guild.id, i.user.id, id, () =>
      removing ? manager.remove(role) : manager.add(role));
  } catch {
    await i.editReply("Could not change your role. Ask staff to check Relay’s permissions and role order.");
    return;
  }
  await i.editReply(warning ?? `${removing ? "Removed" : "Added"} <@&${id}>`);
}
