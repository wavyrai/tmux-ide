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

it.each([
  ["in tmux", () => {}],
  ["by the daemon", () => void registry.renameSession("work-2", "work")],
])("drops the workspace of an ended session when another gets its name %s", async (_, rename) => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 1: "work-2" };
  await list();
  expect(workspaces()).toEqual({ work: "work", "work-2": "work-2" });
  sessions = { 1: "work" };
  rename();
  await list();
  expect(workspaces()).toEqual({ "work-2": "work" });
  const onDisk = JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf8"));
  expect(onDisk.workspaces).toMatchObject([{ name: "work-2", sessionName: "work" }]);
});

it("drops it too when the session ended and the name went over between two lists", async () => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 1: "work" };
  await list();
  expect(workspaces()).toEqual({ "work-2": "work" });
});

it("drops a workspace that never had a session when another session gets its name", async () => {
  registry.add({ name: "planned", projectDir: dir });
  await list();
  sessions = { 0: "planned" };
  await list();
  expect(workspaces()).toEqual({ work: "planned" });
});

it("moves on in a row when each session gets the name of the next", async () => {
  registry.add({ name: "b", projectDir: dir });
  registry.add({ name: "c", projectDir: dir });
  sessions = { 0: "work", 1: "b", 2: "c" };
  await list();
  sessions = { 0: "b", 1: "c" };
  await list();
  expect(workspaces()).toEqual({ work: "b", b: "c" });
});

it("keeps two workspaces that were made for the same session", async () => {
  await list();
  registry.add({ name: "second", sessionName: "work", projectDir: dir });
  await list();
  sessions = { 0: "later" };
  await list();
  await list();
  expect(workspaces()).toEqual({ work: "later", second: "later" });
});
