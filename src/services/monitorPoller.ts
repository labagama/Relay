import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";
import { type Client, EmbedBuilder, type SendableChannels } from "discord.js";
import type { createRepositories } from "../db/repositories.js";
import type { Monitor } from "../db/v3.js";
import { currentStatus } from "./statusPoller.js";

type Monitors = ReturnType<typeof createRepositories>["uptimeMonitors"];
type Target = Pick<Monitor, "name" | "type" | "target" | "expected_status">;
type Result = { up: boolean | null; latency: number | null; code: number | null; players?: string };

export class InvalidTarget extends Error {}
const blocked = new BlockList();
for (const subnet of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3", "::/96", "fc00::/7", "fe80::/10", "ff00::/8",
  "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16"]) {
  const [ip, bits] = subnet.split("/");
  blocked.addSubnet(ip, Number(bits), isIP(ip) === 6 ? "ipv6" : "ipv4");
}

async function resolveTarget(target: string) {
  const url = URL.parse(target);
  if (!url || !/^https?:\/\/[^/]/i.test(target) || /[\s\\]/.test(target) || url.username || url.password)
    throw new InvalidTarget("Enter a public HTTP or HTTPS URL without credentials.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/(^|\.)localhost\.?$/i.test(host)) throw new InvalidTarget("Local addresses are blocked.");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) =>
    !isIP(address) || blocked.check(address, isIP(address) === 6 ? "ipv6" : "ipv4")))
    throw new InvalidTarget("Only public IP addresses are allowed.");
  return { url, ip: addresses[0] };
}

export async function probe(row: Target, initial = false): Promise<Result> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  if (row.type === "minecraft") {
    if (!row.target || row.target === "." || row.target === ".." || /[\s/?#]/.test(row.target))
      throw new InvalidTarget("Enter a game server host or host:port.");
    const data = await currentStatus(row.target);
    return { up: data.online, latency: elapsed(), code: null,
      players: data.online && data.players ? `${data.players.online} / ${data.players.max}` : undefined };
  }
  if (!Number.isInteger(row.expected_status) || (row.expected_status !== 0 &&
    (row.expected_status < 200 || row.expected_status > 599)))
    throw new InvalidTarget("Use 0 for any 2xx or a status code from 200 to 599.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let dispatcher: Agent | undefined;
  try {
    const timeout = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }));
    const { url, ip } = await Promise.race([resolveTarget(row.target), timeout]);
    // Keep the original Host and TLS name, but never resolve again at connect time.
    dispatcher = new Agent({ connect: { autoSelectFamily: false,
      lookup: (_host, _options, done) => done(null, ip.address, ip.family) } });
    const options = { dispatcher, signal: controller.signal, redirect: "manual" as const };
    const response = await fetch(url, options);
    const latency = elapsed();
    await response.body?.cancel();
    return { up: row.expected_status === 0 ? response.ok : response.status === row.expected_status,
      latency, code: response.status };
  } catch (error) {
    if (initial && !dispatcher)
      throw error instanceof InvalidTarget ? error : new InvalidTarget("Cannot resolve this hostname.");
    return { up: false, latency: null, code: null };
  } finally {
    clearTimeout(timer);
    await dispatcher?.destroy();
  }
}

function render(row: Target, result: Result, uptime: number | null) {
  const fields = [
    { name: "Status", value: result.up === null ? "UNKNOWN" : result.up ? "UP" : "DOWN", inline: true },
    { name: "Latency", value: result.latency == null ? "—" : result.latency + " ms", inline: true },
    { name: "24h uptime", value: uptime === null ? "—" : uptime.toFixed(2) + "%", inline: true },
  ];
  if (result.players) fields.push({ name: "Players", value: result.players, inline: true });
  if (result.code) fields.push({ name: "HTTP", value: String(result.code), inline: true });
  const hash = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  const embed = new EmbedBuilder().setTitle(row.name).setColor(result.up === null ? 0xf4b942 : result.up ? 0x22c55e : 0xef4444)
    .addFields(...fields, { name: "Last updated", value: `<t:${Math.floor(Date.now() / 1000)}:R>` });
  return { hash, embed };
}

function decide(row: Pick<Monitor, "type" | "last_status" | "offline_streak">, result: Result) {
  if (result.up === null) return { pending: true, streak: 0 } as const;
  if (row.type === "minecraft" && !result.up && row.last_status !== "down") {
    const streak = row.offline_streak + 1;
    if (streak < 3) return { pending: true, streak } as const;
  }
  return { pending: false, up: result.up } as const;
}

function record(monitors: Monitors, id: number, result: Result, decision: ReturnType<typeof decide>) {
  if (decision.pending) return monitors.pending(id, decision.streak);
  return monitors.record({ monitor_id: id, is_up: decision.up ? 1 : 0,
    latency_ms: result.latency, status_code: result.code });
}

export async function publishMonitor(monitors: Monitors, channel: SendableChannels,
  input: Target & Pick<Monitor, "guild_id" | "alert_channel_id">) {
  const result = await probe(input, true);
  const decision = decide({ type: input.type, last_status: "unknown", offline_streak: 0 }, result);
  const uptime_24h = decision.pending ? null : decision.up ? 100 : 0;
  const display = decision.pending ? { up: null, latency: null, code: null } : result;
  const { embed, hash } = render(input, display, uptime_24h);
  const message = await channel.send({ embeds: [embed] });
  const row = monitors.create({ ...input, channel_id: channel.id, message_id: message.id })!;
  const updated = record(monitors, row.id, result, decision)!;
  monitors.setHash(row.id, hash);
  return { ...updated, last_payload_hash: hash, uptime_24h };
}

async function guildChannel(client: Client, guild: string, id: string) {
  const channel = await client.channels.fetch(id);
  if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guild)
    throw new Error("Monitor channel unavailable");
  return channel;
}

export async function refreshMonitor(client: Client, monitors: Monitors, row: Monitor) {
  if (!monitors.exists(row.id)) return;
  const result = await probe(row);
  const decision = decide(row, result);
  const current = record(monitors, row.id, result, decision);
  if (!current || decision.pending) return;
  if (row.alert_channel_id && row.last_status !== "unknown" && row.last_status !== current.last_status) {
    const alert = new EmbedBuilder().setTitle(result.up ? "Recovery" : "Outage")
      .setDescription(row.name).setColor(result.up ? 0x22c55e : 0xef4444).setTimestamp();
    try {
      const channel = await guildChannel(client, row.guild_id, row.alert_channel_id);
      if (!monitors.exists(row.id)) return;
      await channel.send({ embeds: [alert] });
    } catch (error) {
      console.warn(`Cannot send alert for monitor ${row.id}.`, error instanceof Error ? error.message : "Unknown error");
    }
  }
  const uptime = monitors.uptime(row.id);
  if (uptime === null) return;
  const { embed, hash } = render(row, result, uptime);
  if (!row.message_id || hash === row.last_payload_hash) return;
  const channel = await guildChannel(client, row.guild_id, row.channel_id);
  if (!monitors.exists(row.id)) return;
  await channel.messages.edit(row.message_id, { embeds: [embed] });
  monitors.setHash(row.id, hash);
}

export function startMonitorPoller(client: Client, monitors: Monitors, seconds: number,
  approved: (guild: string) => boolean = () => true) {
  const interval = Math.min(2_147_483_647, Math.max(60, seconds) * 1000);
  let stopping = false;
  let running: Promise<void> | undefined;
  let pruneAt = 0;
  let timer: NodeJS.Timeout;
  async function poll() {
    if (Date.now() >= pruneAt) {
      monitors.prune();
      pruneAt = Date.now() + interval;
    }
    let next = Infinity;
    for (const row of monitors.all()) {
      if (stopping) break;
      if (!approved(row.guild_id)) continue;
      // Setup runs a probe immediately, which may be just before a scheduled sweep.
      const due = Date.parse(row.updated_at.replace(" ", "T") + "Z") + interval;
      if ((row.last_status !== "unknown" || row.last_payload_hash) && due > Date.now()) {
        next = Math.min(next, due);
        continue;
      }
      try {
        await refreshMonitor(client, monitors, row);
      } catch (error) {
        console.warn(`Cannot refresh monitor ${row.id}.`, error instanceof Error ? error.message : "Unknown error");
      }
      next = Math.min(next, Date.now() + interval);
    }
    return Math.max(1000, Math.min(interval, next - Date.now()));
  }
  function schedule(delay: number) {
    if (stopping) return;
    timer = setTimeout(() => {
      running = poll().then(schedule, () => {
        console.warn("Monitor polling failed.");
        schedule(interval);
      });
    }, delay);
  }
  schedule(interval);
  return async () => {
    stopping = true;
    clearTimeout(timer);
    await running;
  };
}
