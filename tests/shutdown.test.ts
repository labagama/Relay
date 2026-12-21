import { Client, Events, type Interaction } from "discord.js";
import { expect, it, vi } from "vitest";
import { commands } from "../src/commands/index.js";

vi.mock("../src/config.js", () => ({
  config: { token: "test", dataDir: ":memory:", sessionSecret: "test", clientId: "test" },
}));
vi.mock("@hono/node-server", () => ({
  serve: () => ({ on: vi.fn(), close: (done: () => void) => done() }),
}));

it("stops accepting interactions and drains active commands before closing Discord and SQLite", async () => {
  const login = vi.spyOn(Client.prototype, "login").mockResolvedValue("test");
  const destroy = vi.spyOn(Client.prototype, "destroy");
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const execute = vi.spyOn(commands.get("ping")!, "execute").mockImplementation(async (_interaction, store) => {
    await gate;
    store.tickets.create("guild", "channel", "user");
  });
  const original = new Set([...process.listeners("SIGTERM"), ...process.listeners("SIGINT")]);
  const interaction = {
    isAutocomplete: () => false, isChatInputCommand: () => true, commandName: "ping",
  } as Interaction;
  try {
    await import("../src/index.js");
    const client = login.mock.instances[0] as Client;
    client.emit(Events.InteractionCreate, interaction);
    expect(execute).toHaveBeenCalledOnce();
    const stop = process.listeners("SIGTERM").find(listener => !original.has(listener))!;
    const shutdown = stop.call(process, "SIGTERM");
    await new Promise(resolve => setImmediate(resolve));
    client.emit(Events.InteractionCreate, interaction);
    expect(execute).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    resume();
    await shutdown;
    await expect(execute.mock.results[0].value).resolves.toBeUndefined();
    expect(destroy).toHaveBeenCalledOnce();
  } finally {
    resume();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) {
        if (!original.has(listener)) process.off(signal, listener);
      }
    }
    vi.restoreAllMocks();
  }
});
