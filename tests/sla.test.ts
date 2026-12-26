import { ChannelType, MessageFlags, type Client, type Message } from "discord.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { createTicketStore, handleTicket, type TicketStore } from "../src/interactions/tickets.js";
import { inboxBus } from "../src/services/inboxBus.js";
import { queueState, dueActions, recordTicketMessage, runTicketSla, startTicketSla } from "../src/services/ticketSla.js";

const hour = 3_600_000;
const settings = { guild_id: "g", staff_role_id: "staff", ticket_category_id: null, ticket_log_channel_id: "log",
  sla_alert_minutes: 10, inactivity_warn_hours: 2, inactivity_close_hours: 3, dm_transcript_to_opener: 0 as const };
let db: ReturnType<typeof openDatabase>;
let store: TicketStore;
const ticket = () => store.tickets.get("c")!;
const send = vi.fn();
const channel = { id: "c", type: ChannelType.GuildText, send };
const guild = { id: "g", channels: { cache: new Map([["c", channel]]), fetch: async () => channel } };
const client = { guilds: { cache: new Map([["g", guild]]) } } as unknown as Client<true>;

beforeEach(() => {
  db = openDatabase(":memory:");
  store = createTicketStore(db);
  store.settings.upsert(settings);
  const row = store.tickets.create("g", "c", "user");
  vi.useFakeTimers({ now: row.created_at * 1000 });
  send.mockReset().mockImplementation(() => ({ createdTimestamp: Date.now() }));
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

function message(id: string, bot = false) {
  recordTicketMessage(store, { guildId: "g", channelId: "c", author: { id, bot },
    createdTimestamp: Date.now() } as Message);
}

it("alerts exactly once at the SLA deadline and stops polling cleanly", async () => {
  const stop = startTicketSla(client, store);
  await vi.advanceTimersByTimeAsync(599_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "<@&staff>" }));
  expect(ticket().sla_alerted_at).toBe(new Date().toISOString());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledTimes(1);
  await stop();
  await vi.advanceTimersByTimeAsync(3 * hour);
  expect(send).toHaveBeenCalledTimes(1);
});

it("finishes an active SLA action on shutdown without starting another ticket", async () => {
  store.tickets.create("g", "second", "other");
  const second = { ...channel, id: "second" };
  const channels = new Map([["c", channel], ["second", second]]);
  const server = { ...guild, channels: { cache: channels, fetch: async (id: string) => channels.get(id) } };
  const discord = { user: { id: "bot" }, guilds: { cache: new Map([["g", server]]) } } as never;
  vi.advanceTimersByTime(10 * 60_000);
  const stop = startTicketSla(discord, store);
  let stopping: Promise<void> | undefined;
  send.mockImplementationOnce(() => { stopping = stop(); });
  await vi.advanceTimersByTimeAsync(60_000);
  await stopping;
  expect(send).toHaveBeenCalledOnce();
  expect(ticket().sla_alerted_at).toBeTruthy();
  expect(store.tickets.get("second")?.sla_alerted_at).toBeNull();
});

it("clears a ticket missing from Discord even with timers off, only after confirmation", async () => {
  store.settings.upsert({ ...settings, sla_alert_minutes: 0, inactivity_warn_hours: 0, inactivity_close_hours: 0 });
  const fetch = vi.fn().mockRejectedValueOnce({ code: 50001 }).mockRejectedValueOnce({ code: 10003 });
  const server = { id: "g", available: true, channels: { cache: new Map(), fetch } };
  const discord = { user: { id: "bot" }, guilds: { cache: new Map([["g", server]]) } } as never;
  const status = vi.fn();
  inboxBus.on("g:1", status);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runTicketSla(discord, store);
    expect(ticket().status).toBe("open");
    expect(status).not.toHaveBeenCalled();
    await runTicketSla(discord, store);
    await runTicketSla(discord, store);
    expect(ticket()).toMatchObject({ status: "closed", closed_at: expect.any(Number), transcript_token: null,
      closed_by: "bot", close_reason: "Ticket channel deleted in Discord" });
    expect(status).toHaveBeenCalledExactlyOnceWith({ kind: "status", status: "closed", claimed_by: null });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
    inboxBus.off("g:1", status);
  }
});

it("ignores bots and closed tickets, preserves first response and resets warnings only for the opener", () => {
  message("bot", true);
  expect(ticket().last_message_at).toBeNull();
  const first = new Date().toISOString();
  message("staff");
  store.tickets.markWarning(ticket(), first);
  vi.advanceTimersByTime(hour);
  message("admin");
  expect(ticket()).toMatchObject({ first_response_at: first, first_responder_id: "staff", last_staff_message_at: new Date().toISOString(),
    inactivity_warned_at: first });
  expect(dueActions(ticket(), settings, Date.now()).alert).toBe(false);
  message("user");
  expect(ticket()).toMatchObject({ inactivity_warned_at: null, last_opener_message_at: new Date().toISOString() });
  store.tickets.close("c");
  const closed = ticket();
  vi.advanceTimersByTime(hour);
  message("staff");
  expect(ticket()).toEqual(closed);
});

it("keeps activity timestamps and warning state intact when older messages arrive late", () => {
  const earlier = new Date().toISOString();
  vi.advanceTimersByTime(hour);
  message("user");
  message("staff");
  vi.advanceTimersByTime(2 * hour);
  store.tickets.markWarning(ticket(), new Date().toISOString());
  const before = ticket();
  store.tickets.recordMessage("g", "c", "user", earlier);
  store.tickets.recordMessage("g", "c", "staff", earlier);
  expect(ticket()).toEqual(before);
  message("user");
  expect(ticket().inactivity_warned_at).toBeNull();
});

it("does not deliver disabled alerts or warnings after a pending channel lookup", async () => {
  vi.advanceTimersByTime(3 * hour);
  const changed = { id: "g", channels: { fetch: async () => {
    store.settings.upsert({ ...settings, sla_alert_minutes: 0, inactivity_warn_hours: 0 });
    return channel;
  } } };
  await runTicketSla({ guilds: { cache: new Map([["g", changed]]) } } as never, store);
  expect(send).not.toHaveBeenCalled();
  expect(ticket()).toMatchObject({ sla_alerted_at: null, inactivity_warned_at: null });
});

it("warns from opener activity and counts the close delay from the actual warning", async () => {
  vi.advanceTimersByTime(hour);
  message("user");
  message("staff");
  vi.advanceTimersByTime(2 * hour - 1);
  await runTicketSla(client, store);
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await runTicketSla(client, store);
  await runTicketSla(client, store);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].components[0].toJSON().components[0].custom_id).toBe("ticket:keep_open:1");
  expect(dueActions(ticket(), settings, Date.now() + 3 * hour - 1).close).toBe(false);
  expect(dueActions(ticket(), settings, Date.now() + 3 * hour).close).toBe(true);
  expect(dueActions(ticket(), { ...settings, inactivity_close_hours: 0 }, Date.now() + 4 * hour).close).toBe(false);
});

it("does not restore a warning if the opener replies while it is being delivered", async () => {
  message("staff");
  vi.advanceTimersByTime(2 * hour);
  const remove = vi.fn();
  send.mockImplementationOnce(() => { message("user"); return { createdTimestamp: Date.now(), delete: remove }; });
  await runTicketSla(client, store);
  expect(remove).toHaveBeenCalled();
  expect(ticket().inactivity_warned_at).toBeNull();
});

it("allows only the opener to reset the timer via Keep Open and disables the button", async () => {
  store.tickets.markWarning(ticket(), new Date().toISOString());
  vi.advanceTimersByTime(2 * hour);
  const interaction = { inCachedGuild: () => true, isButton: () => true, isStringSelectMenu: () => false, channelId: "c", guildId: "g",
    customId: "ticket:keep_open:1", user: { id: "other" }, reply: vi.fn(), deferReply: vi.fn(),
    editReply: vi.fn(), message: { edit: vi.fn() } };
  await handleTicket(interaction as never, store);
  expect(ticket().inactivity_warned_at).not.toBeNull();
  interaction.user.id = "user";
  await handleTicket(interaction as never, store);
  expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  expect(interaction.message.edit.mock.calls[0][0].components[0].toJSON().components[0].disabled).toBe(true);
  expect(ticket()).toMatchObject({ inactivity_warned_at: null, last_opener_message_at: new Date().toISOString() });
  expect(dueActions(ticket(), settings, Date.now() + 2 * hour - 1).warn).toBe(false);
  expect(dueActions(ticket(), settings, Date.now() + 2 * hour).warn).toBe(true);
});

it("resets a warning when a reply sent before the HTTP acknowledgement arrives late", async () => {
  message("staff");
  vi.advanceTimersByTime(2 * hour);
  const sent = Date.now();
  send.mockImplementationOnce(() => {
    vi.advanceTimersByTime(1000);
    return { createdTimestamp: sent };
  });
  await runTicketSla(client, store);
  expect(ticket().inactivity_warned_at).toBe(new Date(sent).toISOString());
  store.tickets.recordMessage("g", "c", "user", new Date(sent + 500).toISOString());
  expect(ticket().inactivity_warned_at).toBeNull();
  expect(dueActions(ticket(), settings, sent + 4 * hour).close).toBe(false);
});

it("withdraws a pending alert when the SLA deadline is extended during delivery", async () => {
  vi.advanceTimersByTime(10 * 60_000);
  const remove = vi.fn();
  send.mockImplementationOnce(() => {
    store.settings.upsert({ ...settings, sla_alert_minutes: 20 });
    return { delete: remove };
  });
  await runTicketSla(client, store);
  expect(remove).toHaveBeenCalledOnce();
  expect(ticket().sla_alerted_at).toBeNull();
  vi.advanceTimersByTime(10 * 60_000);
  await runTicketSla(client, store);
  expect(ticket().sla_alerted_at).toBe(new Date().toISOString());
});

it("keeps the first deadline through reminders and never restarts it on a follow-up", () => {
  vi.advanceTimersByTime(600_000);
  message("user");
  expect(queueState(ticket(), 10, Date.now())).toEqual({ waiting: true, overdue: true, waiting_ms: 600_000 });
  expect(queueState(ticket(), 0, Date.now()).overdue).toBe(false);
  message("staff");
  expect(queueState(ticket(), 10, Date.now()).waiting).toBe(false);
  vi.advanceTimersByTime(hour);
  message("user");
  vi.advanceTimersByTime(hour);
  expect(queueState(ticket(), 10, Date.now())).toEqual({ waiting: true, overdue: false, waiting_ms: hour });
  expect(dueActions(ticket(), settings, Date.now()).alert).toBe(false);
});
