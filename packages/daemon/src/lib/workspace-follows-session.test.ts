import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createNativeTmuxServerCatalog } from "./tmux-server-owner.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

let dir = "";
let registry: WorkspaceRegistry;
/** What tmux has: the name of each session by its number. */
let sessions: Record<number, string>;

const answer = () =>
  Object.entries(sessions)
    .map(([id, name]) => `22\t$${id}\t1234\t${name}\t%${id}\t@${id}\t1\t${dir}`)
    .join("\n") || "tmux-ide-empty-catalog-v1";
// A new catalog for every read, as the daemon does it.
const list = (run: () => string | Promise<string> = answer) =>
  createNativeTmuxServerCatalog(registry, async () => run())();
const workspaces = () =>
  Object.fromEntries(registry.list().map(({ name, sessionName }) => [name, sessionName]));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "follows-session-"));
  registry = new WorkspaceRegistry({ dir, listSessions: () => [] });
  registry.add({ name: "work", projectDir: dir });
  sessions = { 0: "work" };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("keeps its session when that gets another name in tmux, also on disk", async () => {
  await list();
  sessions = { 0: "later" };
  await list();
  expect(workspaces()).toEqual({ work: "later" });
  expect(readFileSync(join(dir, "workspaces.json"), "utf8")).toContain('"sessionName": "later"');
});

it("follows its own session, not another one that took the name", async () => {
  registry.add({ name: "other", projectDir: dir });
  sessions = { 0: "work", 1: "other" };
  await list();
  sessions = { 0: "other", 1: "work" };
  await list();
  expect(workspaces()).toEqual({ work: "other", other: "work" });
});

it("replaces a discovered workspace, and one that a list made for the new name", async () => {
  sessions = { 0: "work", 1: "found" };
  await list();
  await list();
  sessions = { 0: "work", 1: "found-later" };
  await list();
  expect(workspaces()).toEqual({ work: "work", "found-later": "found-later" });
  registry.add({ name: "later", projectDir: dir, persistence: "volatile" });
  sessions = { 0: "later" };
  await list();
  expect(workspaces()).toEqual({ work: "later" });
});

it("does not go back to the old name for a list from before a rename", async () => {
  await list();
  const old = answer();
  await list(() => {
    sessions = { 0: "new" };
    registry.renameSession("work", "new");
    return old;
  });
  expect(registry.get("work")?.sessionName).toBe("new");
  await list();
  expect(workspaces()).toEqual({ work: "new" });
});

it("takes the session that starts again under its name", async () => {
  await list();
  sessions = {};
  await list();
  sessions = { 5: "work" };
  await list();
  sessions = { 5: "again" };
  await list();
  expect(workspaces()).toEqual({ work: "again" });
});
