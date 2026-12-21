import { afterEach, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/index.js";
import { selfRoleRepository } from "../src/db/selfRoles.js";
import { handleRole } from "../src/interactions/roles.js";

afterEach(() => { vi.useRealTimers(); });

it("blocks both toggle directions across panels and repository reloads until the exact deadline", async () => {
  vi.useFakeTimers();
  const db = openDatabase(":memory:");
  const guild = { id: "1", roles: { cache: new Map() } };
  const role = { id: "2", editable: true, guild };
  guild.roles.cache.set(role.id, role);
  const roles = { cache: new Map(), add: vi.fn(), remove: vi.fn() };
  const interaction = { guild, user: { id: "3" }, member: { roles }, customId: "role:toggle:2",
    inCachedGuild: () => true, deferReply: vi.fn(), editReply: vi.fn() };
  const click = () => handleRole(interaction as never, selfRoleRepository(db));
  await click();
  expect(roles.add).toHaveBeenCalledOnce();
  roles.cache.set(role.id, role);
  vi.advanceTimersByTime(29999);
  await click();
  expect(interaction.editReply).toHaveBeenLastCalledWith(expect.stringContaining("1s"));
  expect(roles.remove).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await click();
  expect(roles.remove).toHaveBeenCalledOnce();
  roles.cache.clear();
  await click();
  expect(roles.add).toHaveBeenCalledOnce();
  db.close();
});

it("isolates pending changes, allows retry on failure and honors guild overrides", async () => {
  const db = openDatabase(":memory:");
  const repo = selfRoleRepository(db);
  const apply = vi.fn().mockRejectedValueOnce(new Error("Discord error")).mockResolvedValue(undefined);
  const change = () => repo.change("1", "2", "3", apply);
  const failed = change();
  const duplicate = change();
  await expect(failed).rejects.toThrow("Discord error");
  expect(await duplicate).toContain("already");
  await change();
  expect(apply).toHaveBeenCalledTimes(2);
  repo.setCooldown("1", 60);
  expect(await change()).toContain("60s");
  await repo.change("1", "2", "4", apply);
  await repo.change("1", "4", "3", apply);
  await repo.change("4", "2", "3", apply);
  repo.setCooldown("1", 0);
  await change();
  expect(apply).toHaveBeenCalledTimes(6);
  db.close();
});
