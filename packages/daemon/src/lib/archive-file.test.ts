import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archivePath, changeArchive, loadArchive } from "./archive-file.ts";
import type { ArchiveEntry } from "./archive-record.ts";
import { acquirePrivateOperationLock } from "./private-operation-lock.ts";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    writeFileSync: vi.fn(original.writeFileSync),
    fsyncSync: vi.fn(original.fsyncSync),
    renameSync: vi.fn(original.renameSync),
  };
});

let root = "";
let path = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archive-file-"));
  path = join(root, "archive.json");
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function entry(fields: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return {
    id: randomUUID(),
    state: "archived",
    archivedAt: 1_000,
    changedAt: 1_000,
    name: "pnpm dev",
    server: { socketPath: "/tmp/tmux-1/default", pid: 42, startTime: 900 },
    paneId: "pane.1",
    folder: "/work/web",
    command: { line: "pnpm dev", exact: true },
    session: { name: "web", folder: "/work" },
    place: {
      windowId: "window.1",
      layouts: [
        { layout: "aaaa,1", panes: ["pane.1", "pane.2"], zoomed: false },
        { layout: "bbbb,2", panes: ["pane.1", "pane.3"], zoomed: true },
      ],
    },
    agent: null,
    chat: null,
    ...fields,
  };
}
const add = (one: ArchiveEntry) => changeArchive([{ type: "add", entry: one }], path);
const ids = () => loadArchive(path).entries.map(({ id }) => id);
const onDisk = () => JSON.parse(readFileSync(path, "utf8"));
const save = (value: unknown) => writeFileSync(path, JSON.stringify(value));
/** All that is beside the archive: nothing half-written, no lock. */
const beside = () => readdirSync(root).filter((name) => name !== "archive.json");

describe("the archive's file", () => {
  it("is in the daemon's own folder", () => {
    vi.stubEnv("TMUX_IDE_REGISTRY_DIR", root);
    expect(archivePath()).toBe(path);
  });

  it("is empty before anything is archived, and isn't made by reading", () => {
    expect(loadArchive(path)).toEqual({ entries: [], notKnown: 0 });
    expect(readdirSync(root)).toEqual([]);
  });

  it("adds, updates and removes, for the owner's eyes only", async () => {
    const [first, second] = [entry(), entry({ place: null, command: null, folder: null })];
    await add(first);
    expect(await add(second)).toEqual({ entries: [first, second], notKnown: 0 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await changeArchive(
      [{ type: "update", id: first.id, fields: { state: "ended", changedAt: 2_000 } }],
      path,
    );
    expect(loadArchive(path).entries).toEqual([
      { ...first, state: "ended", changedAt: 2_000 },
      second,
    ]);
    await changeArchive([{ type: "remove", id: first.id }], path);
    await changeArchive([{ type: "remove", id: first.id }], path);
    expect(loadArchive(path).entries).toEqual([second]);
    expect(beside()).toEqual([]);
  });

  it("makes all changes or none", async () => {
    const [first, second] = [entry(), entry()];
    await add(first);
    await expect(
      changeArchive(
        [
          { type: "add", entry: second },
          { type: "update", id: randomUUID(), fields: { state: "ended" } },
        ],
        path,
      ),
    ).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_GONE" });
    await expect(add(first)).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_EXISTS" });
    expect(ids()).toEqual([first.id]);
  });

  it("keeps the id of an entry, whatever an update says", async () => {
    const one = entry();
    await add(one);
    const fields: Partial<ArchiveEntry> = { id: randomUUID(), state: "ended" };
    await changeArchive([{ type: "update", id: one.id, fields }], path);
    expect(loadArchive(path).entries).toEqual([{ ...one, state: "ended" }]);
  });

  it("doesn't write when nothing changes", async () => {
    const one = entry();
    await add(one);
    const before = statSync(path).ino;
    await changeArchive([{ type: "update", id: one.id, fields: { state: "archived" } }], path);
    await changeArchive([{ type: "remove", id: randomUUID() }], path);
    expect(statSync(path).ino).toBe(before);
  });
});

describe("a file that can't be read", () => {
  const one = entry();
  const whole = JSON.stringify({ version: 1, entries: [one] });
  const accent = Buffer.from(JSON.stringify({ version: 1, entries: [{ ...one, name: "é" }] }));
  it.each([
    ["cut off", whole.slice(0, -5), "ARCHIVE_DAMAGED"],
    ["empty", "", "ARCHIVE_DAMAGED"],
    ["not an object", "[]", "ARCHIVE_DAMAGED"],
    ["nothing", "null", "ARCHIVE_DAMAGED"],
    ["without a version", JSON.stringify({ entries: [one] }), "ARCHIVE_DAMAGED"],
    ["with an impossible version", whole.replace(":1,", ":0,"), "ARCHIVE_DAMAGED"],
    ["without entries", JSON.stringify({ version: 1 }), "ARCHIVE_DAMAGED"],
    ["with an entry twice", JSON.stringify({ version: 1, entries: [one, one] }), "ARCHIVE_DAMAGED"],
    ["with a damaged letter", accent.filter((byte) => byte !== 0xa9), "ARCHIVE_DAMAGED"],
    ["from a newer version", JSON.stringify({ version: 2, entries: [one] }), "ARCHIVE_NEWER"],
    ["newer, in another shape", JSON.stringify({ version: 2, panes: {} }), "ARCHIVE_NEWER"],
    ["too large", Buffer.alloc(8 * 1024 * 1024 + 1, " "), "ARCHIVE_TOO_LARGE"],
  ])("%s: says so and leaves it as it is", async (_, contents, code) => {
    writeFileSync(path, contents);
    const before = readFileSync(path);
    expect(() => loadArchive(path)).toThrow(
      expect.objectContaining({ code, message: expect.stringContaining(path) }),
    );
    await expect(add(entry())).rejects.toMatchObject({ code });
    await expect(changeArchive([{ type: "remove", id: one.id }], path)).rejects.toMatchObject({
      code,
    });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(beside()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("no permission: never an empty archive", async () => {
    writeFileSync(path, whole);
    chmodSync(path, 0o000);
    expect(() => loadArchive(path)).toThrow(
      expect.objectContaining({ code: "ARCHIVE_UNREADABLE" }),
    );
    await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_UNREADABLE" });
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe(whole);
  });
});

describe("what a later version added", () => {
  const one = entry();
  const later = {
    version: 1,
    writtenBy: "3.1",
    entries: [
      {
        ...one,
        pinned: true,
        server: { ...one.server, epoch: "e1" },
        place: {
          ...one.place,
          side: "left",
          layouts: one.place!.layouts.map((layout, index) => ({ ...layout, size: index })),
        },
      },
      { ...entry(), state: "relaunching" },
      { id: randomUUID(), kind: "browser", url: "http://localhost" },
      "a note",
    ],
  };
  const changed = (fields: object) => ({
    ...later,
    entries: [{ ...later.entries[0]!, ...fields }, ...later.entries.slice(1)],
  });

  it("isn't shown, but counted", () => {
    save(later);
    expect(loadArchive(path)).toEqual({ entries: [one], notKnown: 3 });
  });

  it("stays when an entry is added or removed", async () => {
    save(later);
    const mine = entry();
    await add(mine);
    expect(onDisk()).toEqual({ ...later, entries: [...later.entries, mine] });
    await changeArchive([{ type: "remove", id: mine.id }], path);
    expect(onDisk()).toEqual(later);
  });

  it("stays in an entry that is updated, also inside its fields", async () => {
    save(later);
    await changeArchive(
      [
        {
          type: "update",
          id: one.id,
          fields: {
            state: "ended",
            server: { ...one.server, pid: 43 },
            place: {
              windowId: "window.2",
              layouts: [
                one.place!.layouts[1]!,
                { layout: "cccc,3", panes: ["pane.1", "pane.4"], zoomed: false },
              ],
            },
          },
        },
      ],
      path,
    );
    expect(onDisk()).toEqual(
      changed({
        state: "ended",
        server: { ...one.server, pid: 43, epoch: "e1" },
        place: {
          windowId: "window.2",
          side: "left",
          layouts: [
            { ...one.place!.layouts[1], size: 1 },
            { layout: "cccc,3", panes: ["pane.1", "pane.4"], zoomed: false },
          ],
        },
      }),
    );
  });

  it("can't be changed, removed or replaced by this version", async () => {
    save(later);
    const { id } = later.entries[1] as ArchiveEntry;
    for (const change of [
      { type: "update", id, fields: { state: "ended" } },
      { type: "remove", id },
    ] as const)
      await expect(changeArchive([change], path)).rejects.toMatchObject({
        code: "ARCHIVE_ENTRY_NOT_KNOWN",
      });
    await expect(add(entry({ id }))).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_EXISTS" });
    expect(onDisk()).toEqual(later);
  });
});

describe("a write that fails or is cut off", () => {
  const full = () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  };

  it.each(["fsyncSync", "renameSync"] as const)("%s fails: the old file stays", async (call) => {
    const one = entry();
    await add(one);
    const real = vi.mocked(fs[call]).getMockImplementation() as (...args: unknown[]) => void;
    vi.mocked(fs[call] as (...args: unknown[]) => void).mockImplementation((...args) =>
      call === "fsyncSync" || args[1] === path ? full() : real(...args),
    );
    try {
      await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_NOT_SAVED" });
    } finally {
      vi.mocked(fs[call] as (...args: unknown[]) => void).mockImplementation(real);
    }
    expect(ids()).toEqual([one.id]);
    expect(beside()).toEqual([]);
    await add(entry());
    expect(ids()).toHaveLength(2);
  });

  it("is on disk before it takes the old one's place", async () => {
    await add(entry());
    const saved = vi.mocked(fs.fsyncSync).mock.invocationCallOrder[0]!;
    const at = vi.mocked(fs.renameSync).mock.calls.findIndex(([, to]) => to === path);
    expect(vi.mocked(fs.renameSync).mock.invocationCallOrder[at]).toBeGreaterThan(saved);
  });

  it("refuses an archive that it couldn't read again", async () => {
    const one = entry();
    await add(one);
    await expect(add(entry({ name: "x".repeat(8 * 1024 * 1024) }))).rejects.toMatchObject({
      code: "ARCHIVE_TOO_LARGE",
    });
    expect(ids()).toEqual([one.id]);
  });
});

/** Another daemon: a process of its own, which runs `script` with the archive's functions. */
function daemon(script: string): Promise<{ code: number | null; signal: string | null }> {
  const module = (name: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, name)));
  const source = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { changeArchive } from ${module("archive-file.ts")};
    const path = ${JSON.stringify(path)};
    const like = ${JSON.stringify(entry())};
    const add = (id) => changeArchive([{ type: "add", entry: { ...like, id } }], path);
    ${script}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
}

describe("several daemons", () => {
  it("lose nothing when they write at the same time", { timeout: 60_000 }, async () => {
    const lists = [0, 1, 2].map(() => Array.from({ length: 20 }, () => randomUUID()));
    const ends = await Promise.all(
      lists.map((list) => daemon(`for (const id of ${JSON.stringify(list)}) await add(id);`)),
    );
    expect(ends).toEqual(lists.map(() => ({ code: 0, signal: null })));
    expect(ids().sort()).toEqual(lists.flat().sort());
    expect(beside()).toEqual([]);
  });

  it("lose nothing within one process either", async () => {
    const entries = Array.from({ length: 10 }, () => entry());
    await Promise.all(entries.map(add));
    expect(ids().sort()).toEqual(entries.map(({ id }) => id).sort());
  });

  it.each([
    ["before", false],
    ["after", true],
  ])("one killed right %s the new file takes its place", { timeout: 30_000 }, async (_, after) => {
    const [first, cutOff, next] = [entry(), entry(), entry()];
    await add(first);
    const end = await daemon(`
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to !== path) return rename(from, to);
        if (${after}) rename(from, to);
        process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();
      await add(${JSON.stringify(cutOff.id)});`);
    expect(end.signal).toBe("SIGKILL");
    const there = after ? [first.id, cutOff.id] : [first.id];
    expect(ids()).toEqual(there);
    // It left its lock, and its half of the write.
    expect(beside()).toHaveLength(after ? 1 : 2);
    await add(next);
    expect(ids()).toEqual([...there, next.id]);
    expect(beside()).toEqual([]);
  });

  it("don't write while another one does", async () => {
    await add(entry());
    const before = readFileSync(path, "utf8");
    const release = await acquirePrivateOperationLock(`${path}.lock`, 1_000);
    const change = { type: "add", entry: entry() } as const;
    await expect(changeArchive([change], path, { lockWaitMs: 20 })).rejects.toMatchObject({
      code: "ARCHIVE_BUSY",
    });
    expect(readFileSync(path, "utf8")).toBe(before);
    release();
    await changeArchive([change], path);
    expect(ids()).toHaveLength(2);
  });

  it("makes the folder when it isn't there yet", async () => {
    const deep = join(root, "new", "archive.json");
    await changeArchive([{ type: "add", entry: entry() }], deep);
    expect(loadArchive(deep).entries).toHaveLength(1);
  });
});
