import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProgram } from "@tmux-ide/tmux-bridge";
import type { ArchiveError } from "./archive-error.ts";
import { archivePath, changeArchive, loadArchive } from "./archive-file.ts";
import type { ArchiveEntry } from "./archive-record.ts";

vi.mock("@tmux-ide/tmux-bridge", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tmux-ide/tmux-bridge")>();
  return { ...original, runProgram: vi.fn(original.runProgram) };
});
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
    paneId: `pane.${randomUUID()}`,
    folder: "/work/web",
    command: { line: "pnpm dev", exact: true },
    session: { id: "$3", created: 950, name: "web", folder: "/work" },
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
const add = (one: ArchiveEntry) => changeArchive(() => [{ type: "add", entry: one }], path);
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
      () => [{ type: "update", id: first.id, fields: { state: "ended", changedAt: 2_000 } }],
      path,
    );
    expect(loadArchive(path).entries).toEqual([
      { ...first, state: "ended", changedAt: 2_000 },
      second,
    ]);
    await changeArchive(() => [{ type: "remove", id: first.id }], path);
    await changeArchive(() => [{ type: "remove", id: first.id }], path);
    expect(loadArchive(path).entries).toEqual([second]);
    expect(beside()).toEqual([]);
  });

  it("makes all changes or none", async () => {
    const [first, second] = [entry(), entry()];
    await add(first);
    await expect(
      changeArchive(
        () => [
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
    await changeArchive(() => [{ type: "update", id: one.id, fields }], path);
    expect(loadArchive(path).entries).toEqual([{ ...one, state: "ended" }]);
  });

  it("doesn't write when nothing changes", async () => {
    const one = entry();
    await add(one);
    const before = statSync(path).ino;
    await changeArchive(
      () => [{ type: "update", id: one.id, fields: { state: "archived" } }],
      path,
    );
    await changeArchive(() => [{ type: "remove", id: randomUUID() }], path);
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
    await expect(changeArchive(() => [{ type: "remove", id: one.id }], path)).rejects.toMatchObject(
      {
        code,
      },
    );
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(beside()).toEqual([]);
  });

  it("is never quoted: a command can hold a secret", async () => {
    const command = { line: "TOKEN=abc123 ./run", exact: true };
    const contents = JSON.stringify({ version: 1, entries: [entry({ command })] });
    writeFileSync(path, contents.replace('"TOKEN', "TOKEN"));
    const errors = [
      await add(entry()).catch((error: unknown) => error),
      await (async () => loadArchive(path))().catch((error: unknown) => error),
    ] as ArchiveError[];
    for (const error of errors) {
      expect(error.code).toBe("ARCHIVE_DAMAGED");
      expect(inspect(error) + JSON.stringify(error.toJSON())).not.toMatch(/TOKEN|abc/u);
    }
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
      { ...entry(), state: "resting" },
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
    await changeArchive(() => [{ type: "remove", id: mine.id }], path);
    expect(onDisk()).toEqual(later);
  });

  it("stays in an entry that is updated, also inside its fields", async () => {
    save(later);
    await changeArchive(
      () => [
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
      await expect(changeArchive(() => [change], path)).rejects.toMatchObject({
        code: "ARCHIVE_ENTRY_NOT_KNOWN",
      });
    await expect(add(entry({ id }))).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_EXISTS" });
    expect(onDisk()).toEqual(later);
  });
});

describe("a choice made with the lock", () => {
  it("adds a terminal once, also when two ask at the same time", async () => {
    const one = entry();
    const addOnce = (id: string) =>
      changeArchive(
        ({ entries }) =>
          entries.some(({ paneId }) => paneId === one.paneId)
            ? []
            : [{ type: "add", entry: { ...one, id } }],
        path,
      );
    await Promise.all([addOnce(randomUUID()), addOnce(randomUUID())]);
    expect(ids()).toHaveLength(1);
  });

  it("refuses the same terminal under another id", async () => {
    const [one, other] = [entry(), entry()];
    await add(one);
    await add(other);
    const again = { ...one, id: randomUUID() };
    await expect(add(again)).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_EXISTS" });
    await expect(
      changeArchive(() => [{ type: "update", id: other.id, fields: { paneId: one.paneId } }], path),
    ).rejects.toMatchObject({ code: "ARCHIVE_ENTRY_EXISTS" });
    // The same pane id on the next server is another terminal.
    for (const server of [
      { ...one.server, pid: 43 },
      { ...one.server, startTime: 901 },
      { ...one.server, socketPath: "/tmp/other" },
    ])
      await add({ ...again, id: randomUUID(), server });
    expect(ids()).toHaveLength(5);
  });

  it("knows a terminal also in an entry that it can't read, and can still change two of one", async () => {
    const [one, twin] = [entry(), entry()];
    const strange = { ...twin, state: "resting" };
    save({ version: 1, entries: [one, { ...one, id: twin.id }, { ...strange, id: randomUUID() }] });
    await expect(add({ ...twin, id: randomUUID() })).rejects.toMatchObject({
      code: "ARCHIVE_ENTRY_EXISTS",
    });
    await changeArchive(() => [{ type: "update", id: one.id, fields: { state: "ended" } }], path);
    expect(loadArchive(path).entries[0]!.state).toBe("ended");
  });

  it("lets one of two requests start a terminal again", async () => {
    const one = entry({ state: "killed" });
    await add(one);
    let starts = 0;
    const relaunch = () => {
      let mine = false;
      return changeArchive(({ entries }) => {
        mine = entries.find(({ id }) => id === one.id)?.state === "killed";
        return mine ? [{ type: "update", id: one.id, fields: { state: "relaunching" } }] : [];
      }, path).then(() => {
        if (mine) starts += 1;
      });
    };
    await Promise.all([relaunch(), relaunch()]);
    expect(starts).toBe(1);
  });

  it("changes nothing when the choice fails, and the next one goes on", async () => {
    await expect(
      changeArchive(() => {
        throw new Error("no");
      }, path),
    ).rejects.toThrow("no");
    await add(entry());
    expect(ids()).toHaveLength(1);
  });
});

describe("what isn't an entry", () => {
  const secret = "TOKEN=abc ./run";
  const bad = {
    ...entry(),
    name: "",
    command: { line: secret, exact: "yes" },
  } as unknown as ArchiveEntry;

  it("is refused by the names of its fields, without what they say", async () => {
    const refused = { code: "ARCHIVE_ENTRY_INVALID" };
    const error = await add(bad).catch((reason: unknown) => reason as Error);
    expect(error).toMatchObject({ ...refused, name: "ArchiveError" });
    expect((error as Error).message).toContain("name, command.exact");
    expect(JSON.stringify(error) + String(error)).not.toContain("TOKEN");
    await expect(add(null as unknown as ArchiveEntry)).rejects.toMatchObject(refused);
    const one = entry();
    await add(one);
    await expect(
      changeArchive(
        () => [{ type: "update", id: one.id, fields: { changedAt: Number.NaN } }],
        path,
      ),
    ).rejects.toMatchObject(refused);
    expect(loadArchive(path).entries).toEqual([one]);
  });
});

describe("a link", () => {
  it("whose target is away is an error, and stays", async () => {
    const away = join(root, "disk", "archive.json");
    symlinkSync(away, path);
    expect(() => loadArchive(path)).toThrow(
      expect.objectContaining({ code: "ARCHIVE_UNREADABLE" }),
    );
    await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_UNREADABLE" });
    expect(readlinkSync(path)).toBe(away);
    expect(beside()).toEqual([]);
  });

  it("to a folder that is away is an error too", async () => {
    symlinkSync(join(root, "disk"), join(root, "home"));
    const inside = join(root, "home", "state", "archive.json");
    expect(() => loadArchive(inside)).toThrow(
      expect.objectContaining({ code: "ARCHIVE_UNREADABLE" }),
    );
    await expect(
      changeArchive(() => [{ type: "add", entry: entry() }], inside),
    ).rejects.toMatchObject({ code: "ARCHIVE_UNREADABLE" });
  });

  it("to an archive stays, and the archive behind it changes", async () => {
    mkdirSync(join(root, "disk"));
    const real = join(root, "disk", "archive.json");
    const one = entry();
    await changeArchive(() => [{ type: "add", entry: one }], real);
    symlinkSync(real, path);
    await add(entry());
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(loadArchive(real).entries).toHaveLength(2);
    expect(readdirSync(join(root, "disk"))).toEqual(["archive.json"]);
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
      call === "fsyncSync" || args[1] === realpathSync(path) ? full() : real(...args),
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

  it("is on disk before it takes the old one's place, and its name after", async () => {
    await add(entry());
    const synced = vi.mocked(fs.fsyncSync).mock.invocationCallOrder;
    const at = vi
      .mocked(fs.renameSync)
      .mock.calls.findIndex(([, to]) => String(to).endsWith("archive.json"));
    const renamed = vi.mocked(fs.renameSync).mock.invocationCallOrder[at]!;
    expect(synced).toHaveLength(2);
    expect(renamed).toBeGreaterThan(synced[0]!);
    expect(renamed).toBeLessThan(synced[1]!);
  });

  it("says so when only the folder can't be synced, unless it never can", async () => {
    const real = vi.mocked(fs.fsyncSync).getMockImplementation()!;
    const folderFails = (code: string) => {
      vi.mocked(fs.fsyncSync)
        .mockImplementationOnce(real)
        .mockImplementationOnce(() => {
          throw Object.assign(new Error(code), { code });
        });
    };
    folderFails("EIO");
    await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_NOT_CERTAIN" });
    expect(ids()).toHaveLength(1);
    folderFails("EINVAL");
    await add(entry());
    expect(ids()).toHaveLength(2);
  });

  it("a full disk isn't a busy archive", async () => {
    const real = vi.mocked(fs.writeFileSync).getMockImplementation()!;
    vi.mocked(fs.writeFileSync).mockImplementationOnce(full);
    await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_NOT_SAVED" });
    vi.mocked(fs.writeFileSync).mockImplementation(real);
    expect(readdirSync(root)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("nor is a folder that can't be written", async () => {
    chmodSync(root, 0o500);
    try {
      await expect(add(entry())).rejects.toMatchObject({ code: "ARCHIVE_NOT_SAVED" });
      await expect(
        changeArchive(() => [], join(root, "new", "archive.json")),
      ).rejects.toMatchObject({ code: "ARCHIVE_NOT_SAVED" });
    } finally {
      chmodSync(root, 0o700);
    }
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

describe("a lock that was left behind", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
  });
  /** A process that is no daemon. */
  async function stranger(): Promise<number> {
    const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    children.push(child);
    await once(child, "spawn");
    return child.pid!;
  }
  /** A lock as the daemon `pid` leaves it when it is killed `ago` milliseconds after it took it. */
  function leave(pid: number, ago: number): string {
    const lock = `${path}.lock`;
    const owner = join(lock, `owner-${randomUUID()}`);
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(owner, `${pid}\n`, { mode: 0o600 });
    const then = new Date(Date.now() - ago);
    utimesSync(owner, then, then);
    return owner;
  }
  const change = (lockWaitMs: number) =>
    changeArchive(() => [{ type: "add", entry: entry() }], path, { lockWaitMs });

  it("by this process's own number is taken over at once", async () => {
    leave(process.pid, 0);
    await change(0);
    expect(ids()).toHaveLength(1);
    expect(beside()).toEqual([]);
  });

  it("is taken over when its number belongs to a later process", async () => {
    leave(await stranger(), 60_000);
    await change(50);
    expect(ids()).toHaveLength(1);
    expect(beside()).toEqual([]);
  });

  it("isn't taken from a process that can still be writing", async () => {
    const pid = await stranger();
    const owner = leave(pid, 0);
    await expect(change(50)).rejects.toMatchObject({
      code: "ARCHIVE_BUSY",
      message: expect.stringMatching(new RegExp(`Process ${pid} .*delete the folder .*lock`, "u")),
    });
    expect(readFileSync(owner, "utf8")).toBe(`${pid}\n`);
    expect(() => readFileSync(path)).toThrow();
  });

  /** What `ps` answers about the owner, once; `during` runs before it answers. */
  function psSays(start: string, during = () => {}): void {
    vi.mocked(runProgram).mockImplementationOnce(async () => {
      during();
      return `${start}\n`;
    });
  }

  it("isn't taken from a new owner that came while the old one was looked up", async () => {
    const pid = await stranger();
    leave(pid, 60_000);
    let owner = "";
    psSays("Fri Jan  1 12:00:00 2100", () => {
      rmSync(`${path}.lock`, { recursive: true });
      owner = leave(pid, 0);
    });
    await expect(change(50)).rejects.toMatchObject({ code: "ARCHIVE_BUSY" });
    expect(readFileSync(owner, "utf8")).toBe(`${pid}\n`);
  });

  it("isn't taken when `ps` doesn't answer", async () => {
    const pid = await stranger();
    const owner = leave(pid, 60_000);
    vi.mocked(runProgram).mockRejectedValueOnce(new Error("ps did not answer"));
    await expect(change(50)).rejects.toMatchObject({ code: "ARCHIVE_BUSY" });
    expect(readFileSync(owner, "utf8")).toBe(`${pid}\n`);
  });

  it("isn't taken from an owner whose start `ps` gives a second too late", async () => {
    const pid = await stranger();
    const owner = leave(pid, 0);
    const asked = new Date("2027-01-01T12:00:00.100Z");
    utimesSync(owner, asked, asked);
    psSays("Fri Jan  1 12:00:01 2027");
    await expect(change(50)).rejects.toMatchObject({ code: "ARCHIVE_BUSY" });
    psSays("Fri Jan  1 12:00:02 2027");
    await change(50);
    expect(ids()).toHaveLength(1);
  });

  it("is taken over once when several daemons wait for it", { timeout: 30_000 }, async () => {
    leave(await stranger(), 60_000);
    const list = [0, 1, 2, 3].map(() => randomUUID());
    const ends = await Promise.all(list.map((id) => daemon(`await add(${JSON.stringify(id)});`)));
    expect(ends).toEqual(list.map(() => ({ code: 0, signal: null })));
    expect(ids().sort()).toEqual(list.sort());
    expect(beside()).toEqual([]);
  });

  it("isn't waited for longer by who is further back in the queue", async () => {
    leave(await stranger(), 0);
    const start = Date.now();
    const all = await Promise.allSettled(Array.from({ length: 6 }, () => change(400)));
    expect(all.map(({ status }) => status)).toEqual(Array(6).fill("rejected"));
    expect(Date.now() - start).toBeLessThan(1_600);
  });

  it("that can't be understood is an error, not a busy archive", async () => {
    mkdirSync(`${path}.lock`, { mode: 0o700 });
    writeFileSync(join(`${path}.lock`, "notes"), "");
    await expect(change(50)).rejects.toMatchObject({ code: "ARCHIVE_NOT_SAVED" });
    expect(beside()).toEqual(["archive.json.lock"]);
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
    const add = (id) => changeArchive(() => [{ type: "add", entry: { ...like, id, paneId: "pane." + id } }], path);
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

  it("or one of them take turns: each change has a lock of its own", async () => {
    const locks: string[][] = [];
    const look = () =>
      changeArchive(() => {
        locks.push(readdirSync(`${path}.lock`));
        return [];
      }, path);
    await Promise.all([look(), look(), look()]);
    expect(locks.map((names) => names.length)).toEqual([1, 1, 1]);
    expect(new Set(locks.flat()).size).toBe(3);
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
        if (!to.endsWith("archive.json")) return rename(from, to);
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

  it("makes the folder when it isn't there yet", async () => {
    const deep = join(root, "new", "archive.json");
    await changeArchive(() => [{ type: "add", entry: entry() }], deep);
    expect(loadArchive(deep).entries).toHaveLength(1);
  });
});
