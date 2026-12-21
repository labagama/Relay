import type { Client } from "discord.js";
import { afterEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { createRepositories } from "../src/db/repositories.js";
import { fetchStatus, renderStatus, startStatusPoller } from "../src/services/statusPoller.js";

const online = {
  online: true, players: { online: 3, max: 20 },
  version: { name_clean: "1.21" }, motd: { clean: "§aWelcome!" },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("requests the encoded Java address and renders clean online details", async () => {
  const request = vi.fn().mockResolvedValue(Response.json(online));
  vi.stubGlobal("fetch", request);
  const data = await fetchStatus("play.example:25565");
  expect(request).toHaveBeenCalledWith("https://api.mcstatus.io/v2/status/java/play.example%3A25565",
    expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(renderStatus("Relay", data).embed.toJSON()).toMatchObject({
    title: "Relay", color: 0x22c55e, description: "**Online**",
    fields: [
      { name: "Players", value: "3 / 20" }, { name: "Version", value: "1.21" },
      { name: "MOTD", value: "Welcome!" },
      { name: "Last updated", value: expect.stringMatching(/^<t:\d+:R>$/) },
    ],
  });
});

it("requires two explicit offline answers and handles provider outages", async () => {
  vi.useFakeTimers();
  const offline = () => Response.json({ online: false });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(offline()).mockResolvedValueOnce(offline())
    .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(offline())
    .mockResolvedValueOnce(offline()).mockResolvedValueOnce(Response.json({}))
    .mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    })).mockResolvedValueOnce(Response.json(online)));
  const down = renderStatus("Relay", await fetchStatus("server"));
  expect(down.embed.toJSON()).toMatchObject({ color: 0xef4444, description: "**Offline**" });
  expect((await fetchStatus("server")).online).toBeNull();
  expect((await fetchStatus("server")).online).toBeNull();
  const pending = fetchStatus("server");
  await vi.advanceTimersByTimeAsync(5000);
  expect(await pending).toEqual({ online: true, players: online.players });
});

it("limits polling, skips unchanged messages, retries failed edits and stops cleanly", async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockImplementation(() => Response.json(online));
  vi.stubGlobal("fetch", request);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const edit = vi.fn().mockRejectedValueOnce(new Error("Unknown message")).mockResolvedValue(undefined);
  const channel = { guildId: "g", isSendable: () => true, isDMBased: () => false, messages: { edit } };
  const client = { channels: { fetch: vi.fn().mockResolvedValue(channel) } } as unknown as Client;
  const db = openDatabase(":memory:");
  const { monitors } = createRepositories(db);
  monitors.upsert({
    guild_id: "g", channel_id: "c", message_id: "m", server_address: "test.example",
    display_name: null, last_payload_hash: null,
  });
  const stop = startStatusPoller(client, monitors, 1);
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledOnce();
    expect(monitors.get("g")?.last_payload_hash).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(monitors.get("g")?.last_payload_hash).toBe(renderStatus("test.example", online).hash);
    expect(edit).toHaveBeenCalledTimes(2);
    request.mockImplementation(() => Response.json({ ...online, players: { online: 4, max: 20 } }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(edit).toHaveBeenCalledTimes(3);
    await stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    await stop();
    db.close();
  }
});
