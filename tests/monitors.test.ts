import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { ChannelType, type Client, type EmbedBuilder } from "discord.js";
import { generateSignedCookie } from "hono/cookie";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { createRepositories } from "../src/db/repositories.js";
import { InvalidTarget, probe, publishMonitor, refreshMonitor, startMonitorPoller } from "../src/services/monitorPoller.js";
import { createApp } from "../src/web/server.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
const lookupAll: (host: string, options: { all: true }) => Promise<LookupAddress[]> = lookup;
const publicIp = { address: "93.184.216.34", family: 4 };
const target = { type: "http" as const, target: "https://example.org/health", name: "API", expected_status: 200 };
const input = { ...target, guild_id: "g", channel_id: "c", message_id: "m", alert_channel_id: "a" };

function setup() {
  const db = openDatabase(":memory:");
  const store = createRepositories(db);
  const edit = vi.fn();
  const send = vi.fn(async (_payload: { embeds: EmbedBuilder[] }) => ({ id: "m" }));
  const channel = { id: "c", guildId: "g", type: ChannelType.GuildText, send,
    isSendable: () => true, isDMBased: () => false, messages: { edit } };
  const guild = { id: "g", channels: { cache: new Map([["c", channel]]) },
    members: { fetch: async () => ({ id: "42", permissions: { has: () => true } }) } };
  const client = { channels: { fetch: async () => channel },
    guilds: { cache: new Map([["g", guild]]) } } as unknown as Client;
  return { db, store, monitors: store.uptimeMonitors, edit, send, client, channel };
}
let ctx: ReturnType<typeof setup>;
beforeEach(() => {
  ctx = setup();
  vi.mocked(lookupAll).mockReset().mockResolvedValue([publicIp]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null)));
});
afterEach(() => {
  ctx.db.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  "http://127.0.0.1:3000", "http://169.254.169.254/latest/meta-data", "http://localhost",
  "http://localhost.", "http://0x7f000001", "http://127.1", "http://2130706433", "http://0.0.0.0",
  "http://10.1.2.3", "https://172.16.0.1", "http://172.31.255.255", "http://192.168.10.1",
  "http://[::1]", "http://[::]", "https://[fc00::1]", "http://[fd99::1]", "http://[fe80::1]",
  "http://[febf::1]", "http://[::ffff:127.0.0.1]", "http://[::ffff:c0a8:101]",
  "file:///etc/hosts", "ftp://example.org", "https://user:pass@example.org", "not a URL",
])("rejects %s before making a request", async url => {
  await expect(probe({ ...target, target: url }, true)).rejects.toThrow(InvalidTarget);
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects mixed DNS answers and rechecks DNS each poll without following redirects", async () => {
  vi.mocked(lookupAll).mockResolvedValueOnce([publicIp, { address: "fd00::1", family: 6 }])
    .mockResolvedValueOnce([publicIp]).mockResolvedValueOnce([{ address: "10.0.1.1", family: 4 }]);
  await expect(probe(target, true)).rejects.toThrow(InvalidTarget);
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://localhost" } }));
  expect(await probe(target)).toMatchObject({ up: false, code: 302 });
  expect(fetch).toHaveBeenCalledWith(new URL(target.target), expect.objectContaining({
    redirect: "manual", dispatcher: expect.anything(), signal: expect.any(AbortSignal),
  }));
  expect(await probe(target)).toMatchObject({ up: false, code: null });
  expect(fetch).toHaveBeenCalledOnce();
});

it("supports exact and wildcard statuses and aborts after five seconds", async () => {
  vi.useFakeTimers();
  vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 204 }));
  for (const expected_status of [200, 204, 0]) {
    expect((await probe({ ...target, expected_status })).up).toBe(expected_status !== 200);
  }
  vi.mocked(fetch).mockImplementationOnce((_, options) => new Promise((_, reject) => {
    options!.signal!.addEventListener("abort", () => reject(new Error("timeout")));
  }));
  const result = probe(target);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toMatchObject({ up: false, code: null });
});

it("calculates rolling 24-hour uptime and purges only checks older than seven days", () => {
  const { db, monitors, store } = ctx;
  const { id } = monitors.create(input)!;
  expect(monitors.uptime(id)).toBeNull();
  const add = db.prepare("INSERT INTO monitor_checks(monitor_id,is_up,checked_at) VALUES(?,?,datetime('now',?))");
  for (const hours of [1, 2, 23, 25, 169]) add.run(id, hours === 1 ? 0 : 1, `-${hours} hours`);
  expect(monitors.uptime(id)).toBe(66.67);
  monitors.prune();
  expect(store.monitorChecks.list(id)).toHaveLength(4);
});

it("alerts once per transition, skips identical embeds and retains all samples", async () => {
  const { monitors, client, edit, send, store } = ctx;
  vi.spyOn(performance, "now").mockReturnValue(10);
  const { id } = monitors.create(input)!;
  for (const status of [200, 200, 503, 503, 200]) {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));
    await refreshMonitor(client, monitors, monitors.all()[0]);
  }
  expect(send.mock.calls.map(([payload]) => payload.embeds[0].data.title)).toEqual(["Outage", "Recovery"]);
  expect(edit).toHaveBeenCalledTimes(4);
  expect(store.monitorChecks.list(id)).toHaveLength(5);
  expect(monitors.uptime(id)).toBe(60);
});

it("polls game and HTTP monitors no faster than once per minute and stops cleanly", async () => {
  vi.useFakeTimers();
  ctx.monitors.create(input);
  ctx.monitors.create({ ...input, type: "minecraft", target: "play.test" });
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null))
    .mockResolvedValueOnce(Response.json({ online: true, players: { online: 2, max: 10 } }));
  const stop = startMonitorPoller(ctx.client, ctx.monitors, 5);
  await vi.advanceTimersByTimeAsync(59999);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(ctx.monitors.all().map(row => row.last_status)).toEqual(["up", "up"]);
  expect(ctx.edit.mock.calls[1][1].embeds[0].data.fields).toContainEqual(
    expect.objectContaining({ name: "Players", value: "2 / 10" }));
});

it("counts the immediate setup check toward the per-monitor minimum interval", async () => {
  vi.useFakeTimers();
  const { monitors, client, channel, store } = ctx;
  const stop = startMonitorPoller(client, monitors, 60);
  try {
    await vi.advanceTimersByTimeAsync(59_000);
    const row = await publishMonitor(monitors, channel as never, input);
    expect(store.monitorChecks.list(row.id)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(store.monitorChecks.list(row.id)).toHaveLength(2);
  } finally {
    await stop();
  }
});

it("stops work on a removed monitor while Discord is resolving its channel", async () => {
  const { monitors, client, channel, send, edit } = ctx;
  const row = monitors.create(input)!;
  vi.spyOn(client.channels, "fetch").mockImplementation(async () => {
    monitors.remove(row.guild_id, row.id);
    return channel as never;
  });
  await refreshMonitor(client, monitors, row);
  expect(edit).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("protects the API, validates before posting, checks immediately and cascades deletion", async () => {
  const { db, store, send, client } = ctx;
  const app = createApp(client, db, { clientId: "123", sessionSecret: "secret", dataDir: ".", publicUrl: "https://relay.example" });
  const base = "/api/guilds/g/monitors";
  expect((await app.request(base)).status).toBe(401);
  store.webSessions.upsert({ token: "session", user_id: "42", username: "Alex", avatar: null,
    guilds: [{ id: "g", name: "Server", icon: null, permissions: "32" }],
    expires_at: Math.floor(Date.now() / 1000) + 3600 });
  const cookie = (await generateSignedCookie("relay_session", "session", "secret")).split(";")[0];
  const headers = { cookie, "Content-Type": "application/json" };
  const post = (url: string) => app.request(base, { method: "POST", headers,
    body: JSON.stringify({ ...target, target: url, channel_id: "c" }) });
  expect((await post("http://127.0.0.1")).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
  const res = await post(target.target);
  expect(res.status).toBe(201);
  const { id } = await res.json();
  expect(send).toHaveBeenCalledOnce();
  expect(await (await app.request(base, { headers })).json()).toEqual([
    expect.objectContaining({ id, last_status: "up", uptime_24h: 100, last_latency_ms: expect.any(Number) }),
  ]);
  expect(store.monitorChecks.list(id)).toHaveLength(1);
  expect((await app.request(base + "/" + id, { method: "DELETE", headers })).status).toBe(200);
  expect(store.monitorChecks.list(id)).toHaveLength(0);
});

it("confirms Minecraft outages across restarts and recovers on fallback success", async () => {
  vi.useFakeTimers();
  const { db, channel, client, monitors, send, store } = ctx;
  const game = { ...input, type: "minecraft" as const, target: "Mc.Hypixel.net" };
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ online: true }));
  const { id } = await publishMonitor(monitors, channel as never, game);
  expect(fetch).toHaveBeenCalledOnce();
  send.mockClear();
  async function poll(fallback: boolean | null) {
    await vi.advanceTimersByTimeAsync(60_000);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ online: false }))
      .mockResolvedValueOnce(fallback === null ? new Response(null, { status: 429 }) :
        Response.json({ online: fallback, players: { online: 42, max: 100 } }));
    const repo = createRepositories(db).uptimeMonitors;
    await refreshMonitor(client, repo, repo.all()[0]);
  }
  await poll(false);
  await poll(false);
  await poll(null);
  expect(monitors.all()[0]).toMatchObject({ last_status: "up", offline_streak: 0 });
  await poll(false);
  await poll(false);
  expect(send).not.toHaveBeenCalled();
  expect(store.monitorChecks.list(id)).toHaveLength(1);
  expect(monitors.uptime(id)).toBe(100);
  await poll(false);
  expect(monitors.all()[0].last_status).toBe("down");
  await poll(false);
  await poll(null);
  expect(monitors.all()[0].last_status).toBe("down");
  await poll(true);
  expect(fetch).toHaveBeenLastCalledWith("https://api.mcsrvstat.us/3/mc.hypixel.net",
    expect.objectContaining({ headers: { "User-Agent": expect.stringContaining("Relay") } }));
  expect(monitors.all()[0].last_status).toBe("up");
  expect(monitors.uptime(id)).toBe(50);
  expect(send.mock.calls.map(([p]) => p.embeds[0].data.title)).toEqual(["Outage", "Recovery"]);
});

it("starts unconfirmed Minecraft monitors as unknown and counts setup only once", async () => {
  vi.useFakeTimers();
  const { monitors, channel, client, send } = ctx;
  vi.mocked(fetch).mockImplementation(async () => Response.json({ online: false }));
  const stop = startMonitorPoller(client, monitors, 60);
  try {
    await vi.advanceTimersByTimeAsync(59_000);
    const row = await publishMonitor(monitors, channel as never,
      { ...input, type: "minecraft", target: "offline.example" });
    expect(row).toMatchObject({ last_status: "unknown", uptime_24h: null, offline_streak: 1 });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(monitors.all()[0].offline_streak).toBe(1);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(monitors.all()[0].last_status).toBe("down");
    expect(monitors.uptime(row.id)).toBe(0);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await stop();
  }
});
