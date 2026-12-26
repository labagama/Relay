import { afterEach, expect, it, vi } from "vitest";
import { saveDashboard, takeDashboard, trackForm } from "../src/web/public/refresh.js";

afterEach(() => vi.unstubAllGlobals());

it("restores only once on reload for the same account and accessible server", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    setItem: storage.set.bind(storage), getItem: storage.get.bind(storage), removeItem: storage.delete.bind(storage),
  });
  const history = { state: null as unknown, replaceState(value: unknown) { this.state = value; } };
  vi.stubGlobal("history", history);
  const navigation = { type: "reload" };
  vi.stubGlobal("performance", { getEntriesByType: () => [navigation] });
  const state = { user: "42", guild: "1", view: "Inbox", conversation: { id: 7, note: true, drafts: ["reply", "private"] } };
  const servers = [{ id: "1" }];
  saveDashboard(state);
  expect(takeDashboard("42", servers)).toEqual(state);
  expect(takeDashboard("42", servers)).toBeUndefined();
  saveDashboard(state);
  expect(takeDashboard("43", servers)).toBeUndefined();
  saveDashboard(state);
  expect(takeDashboard("42", [])).toBeUndefined();
  saveDashboard(state);
  navigation.type = "navigate";
  history.state = null;
  expect(takeDashboard("42", servers)).toBeUndefined();
  saveDashboard(state);
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
  expect(takeDashboard("42", servers)).toEqual(state);
});

it("keeps edits across reordered choices and repeated inputs without overwriting fresh defaults", () => {
  const field = (name: string, value: string) => ({ name, value, closest: () => null });
  const choice = (id: string) => ({ ...field("choice", id), type: "checkbox", checked: false });
  const first = field("emoji", "a"), second = field("emoji", "b"), selected = choice("5");
  const channel = { ...field("channel", "1"), options: [{ value: "1" }, { value: "2" }] };
  const draft = trackForm({ elements: [first, second, selected, choice("6"), channel] });
  second.value = "";
  selected.checked = true;
  channel.value = "2";
  const elements = [field("emoji", "fresh"), field("emoji", "b"), choice("6"), choice("5"),
    { ...channel, value: "1", options: [{ value: "1" }] }];
  trackForm({ elements }, draft());
  expect(elements).toMatchObject([{ value: "fresh" }, { value: "" }, { checked: false }, { checked: true }, { value: "1" }]);
});

it("drops configuration and ticket drafts after losing the corresponding capability", () => {
  vi.stubGlobal("history", { state: { relayDashboard: true } });
  const guilds = [{ id: "1", capabilities: { configure: false, work: false, archive: true, reporting: false } }];
  for (const view of ["Routing & Defaults", "Inbox", "Overview", "Archive"]) {
    const saved = { user: "42", guild: "1", view, forms: { private: "draft" } };
    vi.stubGlobal("sessionStorage", { getItem: () => JSON.stringify(saved), removeItem: vi.fn() });
    expect(takeDashboard("42", guilds)).toEqual(view === "Archive" ? saved : { user: "42", guild: "1" });
  }
});
