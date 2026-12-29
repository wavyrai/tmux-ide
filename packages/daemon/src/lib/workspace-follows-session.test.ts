import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createNativeTmuxServerCatalog } from "./tmux-server-owner.ts";
import { readWorkspaceRegistrySessionInventory, WorkspaceRegistry } from "./workspace-registry.ts";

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
const onDisk = () => JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf8"));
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
])("gives the name of an ended session to one workspace only, renamed %s", async (_, rename) => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 1: "work-2" };
  await list();
  sessions = { 1: "work" };
  rename();
  await list();
  await list();
  expect(workspaces()).toEqual({ work: "work (ended)", "work-2": "work" });
  expect(onDisk().workspaces).toMatchObject([
    { sessionName: "work (ended)" },
    { sessionName: "work" },
  ]);
});

it("does so when the session ended and the name went over between two lists", async () => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 1: "work" };
  await list();
  expect(workspaces()).toEqual({ work: "work (ended)", "work-2": "work" });
});

it("finds a living session again that lost its name before the daemon knew", async () => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 0: "elsewhere", 1: "work" };
  registry.renameSession("work-2", "work");
  expect(new Set(Object.values(workspaces())).size).toBe(2);
  await list();
  expect(workspaces()).toEqual({ work: "elsewhere", "work-2": "work" });
});

it("moves on in a row when each session gets the name of the next", async () => {
  registry.add({ name: "b", projectDir: dir });
  registry.add({ name: "c", projectDir: dir });
  sessions = { 0: "work", 1: "b", 2: "c" };
  await list();
  sessions = { 0: "b", 1: "c", 2: "d" };
  await list();
  expect(workspaces()).toEqual({ work: "b", b: "c", c: "d" });
  sessions = { 0: "c", 1: "d", 2: "b" };
  await list();
  expect(workspaces()).toEqual({ work: "c", b: "d", c: "b" });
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

it("keeps them together when the daemon renames them one by one", async () => {
  registry.add({ name: "second", sessionName: "work", projectDir: dir });
  await list();
  registry.renameSession("second", "later");
  registry.renameSession("work", "later");
  expect(workspaces()).toEqual({ work: "later", second: "later" });
});

it("gives an ended session's workspace its name back when that is free", async () => {
  registry.add({ name: "work-2", projectDir: dir });
  sessions = { 0: "work", 1: "work-2" };
  await list();
  sessions = { 1: "work" };
  await list();
  // Another session with the name that the second one had is nobody's yet.
  sessions = { 1: "work", 2: "work-2" };
  await list();
  expect(workspaces()).toMatchObject({ work: "work (ended)", "work-2": "work" });
  expect(registry.list().filter((w) => w.sessionName === "work-2")).toHaveLength(1);
  sessions = { 1: "moved" };
  await list();
  expect(workspaces()).toEqual({ work: "work", "work-2": "moved" });
  sessions = { 1: "moved", 3: "work" };
  await list();
  sessions = { 1: "moved", 3: "again" };
  await list();
  expect(workspaces()).toEqual({ work: "again", "work-2": "moved" });
});

it("keeps a project that never had a session when another session gets its name", async () => {
  registry.add({ name: "planned", projectDir: dir });
  await list();
  sessions = { 0: "planned" };
  await list();
  expect(workspaces()).toEqual({ work: "planned", planned: "planned (ended)" });
});

it("does not let an old list move a workspace onto a newer one", async () => {
  await list();
  sessions = { 0: "later" };
  const old = answer();
  await list(() => {
    sessions = { 0: "last", 1: "later" };
    registry.add({ name: "new", sessionName: "later", projectDir: dir });
    return old;
  });
  expect(registry.get("new")?.sessionName).toBe("later");
  await list();
  expect(workspaces()).toEqual({ work: "last", new: "later" });
});

/** A start of the daemon. `marks` is the workspace that a session was opened as. */
const start = async (marks: Record<number, string> = {}, pid = 22) => {
  const raw = Object.entries(sessions)
    .map(([id, name]) => `${pid}\t$${id}\t1234\t${marks[Number(id)] ?? ""}\t${name}`)
    .join("\n");
  registry = new WorkspaceRegistry({ dir });
  return registry.load(() => readWorkspaceRegistrySessionInventory(() => raw));
};

it("finds a session that was renamed while the daemon was down", async () => {
  await list();
  // Another session has the old name now.
  sessions = { 0: "later", 1: "work" };
  expect(await start()).toMatchObject({ removed: [] });
  expect(workspaces()).toEqual({ work: "later" });
  expect(onDisk().workspaces).toMatchObject([{ name: "work", sessionName: "later" }]);
  await list();
  expect(workspaces()).toMatchObject({ work: "later" });
  expect(registry.list().filter((w) => w.sessionName === "work")).toHaveLength(1);
});

it("follows a swap, and a name that went over, while the daemon was down", async () => {
  registry.add({ name: "other", projectDir: dir });
  sessions = { 0: "work", 1: "other" };
  await list();
  sessions = { 0: "other", 1: "work" };
  await start();
  expect(workspaces()).toEqual({ work: "other", other: "work" });
  sessions = { 0: "work" };
  expect(await start()).toMatchObject({ removed: [] });
  expect(workspaces()).toEqual({ work: "work", other: "work (ended)" });
});

it("follows it at the first list when tmux did not answer at the start", async () => {
  await list();
  sessions = { 0: "later", 1: "work" };
  registry = new WorkspaceRegistry({ dir });
  await registry.load(() => ({ status: "unavailable", detail: "" }));
  expect(workspaces()).toEqual({ work: "work" });
  await list();
  expect(workspaces()).toMatchObject({ work: "later" });
});

it("does not take the same number of a new tmux server for the same session", async () => {
  await list();
  sessions = { 0: "strange", 1: "work" };
  await start({}, 23);
  expect(workspaces()).toEqual({ work: "work" });
  await list(() => answer().replaceAll("22\t$", "24\t$"));
  expect(registry.get("work")?.sessionName).toBe("work");
});

it("finds a renamed session by its mark when no id was saved", async () => {
  sessions = { 0: "later" };
  await start({ 0: "work" });
  expect(workspaces()).toEqual({ work: "later" });
});

it.each([
  ["has another name's mark", { 0: "other" }, { 0: "later" }],
  ["is one of two with the mark", { 0: "work", 1: "work" }, { 0: "later", 1: "last" }],
])("does not guess when a session %s", async (_, marks, now) => {
  sessions = now as Record<number, string>;
  await start(marks as Record<number, string>);
  expect(workspaces()).toEqual({});
});

it("heals two workspaces with one session at the next start, by the mark on it", async () => {
  registry.add({ name: "work-2", sessionName: "work", projectDir: dir });
  const file = join(dir, "workspaces.json");
  const before = readFileSync(file, "utf8");
  // Nothing says which one is right, or the plain name is: both keep it.
  for (const mark of ["", "work", "gone"]) {
    writeFileSync(file, before);
    await start({ 0: mark });
    expect(workspaces()).toEqual({ work: "work", "work-2": "work" });
  }
  writeFileSync(file, before);
  expect(await start({ 0: "work-2" })).toMatchObject({ removed: [] });
  expect(workspaces()).toEqual({ work: "work (ended)", "work-2": "work" });
});

it("keeps every workspace when the list of sessions can't be read", async () => {
  await list();
  registry = new WorkspaceRegistry({ dir });
  const result = await registry.load(() => readWorkspaceRegistrySessionInventory(() => "work"));
  expect(result).toEqual({ status: "preserved", reason: "ambiguous" });
  expect(workspaces()).toEqual({ work: "work" });
});
