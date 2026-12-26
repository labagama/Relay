import { createHash } from "node:crypto";
import { type Client, EmbedBuilder } from "discord.js";
import type { createRepositories, StatusMonitor } from "../db/repositories.js";

type Monitors = ReturnType<typeof createRepositories>["monitors"];
interface ServerStatus {
  online: boolean | null;
  players?: { online: number; max: number };
  version?: { name_clean: string };
  motd?: { clean: string };
}

async function requestStatus(url: string, headers?: Record<string, string>): Promise<ServerStatus> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, { signal: controller.signal, headers });
    if (response.ok) {
      const data = await response.json() as ServerStatus;
      if (typeof data?.online === "boolean") return data;
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Network failures and invalid JSON provide no evidence of an outage.
  } finally {
    clearTimeout(timeout);
  }
  return { online: null };
}

export async function fetchStatus(address: string): Promise<ServerStatus> {
  const host = encodeURIComponent(address.toLowerCase());
  const primary = await requestStatus(`https://api.mcstatus.io/v2/status/java/${host}`);
  if (primary.online) return primary;
  const fallback = await requestStatus(`https://api.mcsrvstat.us/3/${host}`, {
    "User-Agent": "Relay/0.1 (Discord Minecraft uptime monitor)",
  });
  if (fallback.online) return { online: true, players: fallback.players };
  return { online: primary.online === false && fallback.online === false ? false : null };
}

function clean(value: unknown, limit: number) {
  return typeof value === "string" ? value.replace(/§[0-9a-fk-orx]/gi, "").trim().slice(0, limit) : "";
}

export function renderStatus(title: string, data: ServerStatus) {
  const { online } = data;
  const players = online ? data.players?.online ?? "?" : null;
  const max = online ? data.players?.max ?? "?" : null;
  const version = online ? clean(data.version?.name_clean, 1024) || "Unknown" : "";
  const motd = online ? clean(data.motd?.clean, 1024) : "";
  const hash = createHash("sha256").update(JSON.stringify([online, players, max, version, motd])).digest("hex");
  const embed = new EmbedBuilder().setTitle(title).setColor(online === null ? 0xf4b942 : online ? 0x22c55e : 0xef4444)
    .setDescription(online === null ? "**Unknown**" : online ? "**Online**" : "**Offline**")
    .setFooter({ text: "Minecraft Java" });
  if (online) {
    embed.addFields(
      { name: "Players", value: `${players} / ${max}`, inline: true },
      { name: "Version", value: version, inline: true },
    );
    if (motd) embed.addFields({ name: "MOTD", value: motd });
  }
  embed.addFields({ name: "Last updated", value: `<t:${Math.floor(Date.now() / 1000)}:R>` });
  return { embed, hash };
}

// Share the same request across setup and polling, including guilds monitoring the same server.
const recent = new Map<string, { expires: number; result: Promise<ServerStatus> }>();
export function currentStatus(address: string) {
  const key = address.toLowerCase();
  const pending = recent.get(key);
  const now = Date.now();
  if (pending && now < pending.expires) return pending.result;
  const result = fetchStatus(address);
  const entry = { expires: now + 60_000, result };
  recent.set(key, entry);
  setTimeout(() => {
    if (recent.get(key) === entry) recent.delete(key);
  }, 60_000).unref();
  return result;
}

export async function refreshMonitor(client: Client, monitors: Monitors, row: StatusMonitor) {
  const data = await currentStatus(row.server_address);
  const { embed, hash } = renderStatus(row.display_name ?? row.server_address, data);
  const isCurrent = () => monitors.get(row.guild_id)?.message_id === row.message_id;
  if (hash === row.last_payload_hash || !isCurrent()) return;

  const channel = await client.channels.fetch(row.channel_id);
  if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== row.guild_id) {
    throw new Error("Status channel unavailable");
  }
  if (!isCurrent()) return;
  await channel.messages.edit(row.message_id, { embeds: [embed] });
  if (isCurrent()) monitors.upsert({ ...row, last_payload_hash: hash });
}

export function startStatusPoller(client: Client, monitors: Monitors, seconds: number) {
  let stopping = false;
  let running: Promise<void> | undefined;
  async function poll() {
    for (const row of monitors.list()) {
      if (stopping) break;
      try {
        await refreshMonitor(client, monitors, row);
      } catch {
        console.warn(`Cannot update status message ${row.message_id} in channel ${row.channel_id}.`);
      }
    }
  }
  const timer = setInterval(() => {
    running ??= poll().catch(() => console.warn("Status polling failed."))
      .finally(() => { running = undefined; });
  }, Math.min(2_147_483_647, Math.max(60, seconds) * 1000));
  return async () => {
    stopping = true;
    clearInterval(timer);
    await running;
  };
}
