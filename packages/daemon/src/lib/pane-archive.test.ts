import { describe, expect, it } from "vitest";
import type { ArchiveEntry } from "./archive-record.ts";
import { createPaneArchive, settledArchive, type PaneMarks } from "./pane-archive.ts";
import { PaneCommandRefused, type PaneCommand } from "./pane-tmux.ts";

const TILED = "ab12,9x9,0,0{4x9,0,0,1,4x9,5,0,2}";
const ID = "4b0f3a52-7a55-4a3c-8c0e-3f2f5f9f6a10";

interface FakePane {
  readonly name: string;
  readonly window?: string;
  readonly stamp?: string;
  readonly mark?: string;
  readonly zoomed?: boolean;
  readonly active?: boolean;
  readonly id?: string;
  readonly layout?: string;
  readonly sessions?: number;
}

/** Answers with these panes; `answers` are what the commands give, in turn. */
function rig(panes: readonly FakePane[], ...answers: readonly (string | Error)[]) {
  const sent: PaneCommand[] = [];
  const left = [...answers];
  const line = ({ name, window = "1", stamp, mark, id, ...pane }: FakePane) =>
    [
      ...["$1", `%${name}`, `@${window}`, pane.layout ?? TILED],
      ...[pane.zoomed ? "1" : "0", pane.active ? "1" : "0", String(pane.sessions ?? 1)],
      ...[id ?? `pane.${name}`, stamp ?? `window.${window}`, mark ?? ""],
    ].join("\t");
  const archive = createPaneArchive({
    listPanes: () => Promise.resolve(panes.map(line).join("\n")),
    run: (command) => {
      sent.push(command);
      const answer = left.shift() ?? "";
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  });
  const find = (name: string, entries: readonly ArchiveEntry[] = []) =>
    archive.find({ sessionName: "work", paneId: `pane.${name}` }, entries);
  const found = async (name: string, entries?: readonly ArchiveEntry[]) => {
    const pane = await find(name, entries);
    if ("outcome" in pane) throw new Error(pane.reason);
    return pane;
  };
  return { archive, sent, find, found };
}

const layout = (names: string, zoomed: string | null = null, text = names) => ({
  layout: text,
  panes: [...names].map((name) => `pane.${name}`),
  zoomed: zoomed && `pane.${zoomed}`,
});
const entry = (
  name: string,
  archivedAt: number,
  layouts: readonly ReturnType<typeof layout>[],
  fields: Partial<ArchiveEntry> = {},
) =>
  ({
    ...{ id: ID, state: "archived", archivedAt, paneId: `pane.${name}` },
    ...{ place: { windowId: "window.1", layouts } },
    ...fields,
  }) as ArchiveEntry;
const named = (names: string): FakePane[] => [...names].map((name) => ({ name }));
const AWAY = (name: string): FakePane => ({ name, window: "9", stamp: "", mark: ID });
const UNMARK = (name: string) => ["set-option", "-pu", "-t", `%${name}`, "@tmux_ide_archived"];
const exited = (stderr = "") => Object.assign(new Error("tmux failed"), { code: 1, stderr });

describe("archiving a pane", () => {
  it("marks it first, and then moves it, in one request", async () => {
    const { archive, sent, found } = rig(named("123"));
    const pane = await found("2");
    expect(pane.place).toEqual({
      windowId: "window.1",
      layouts: [layout("123", null, TILED)],
    });
    expect(await archive.archive(pane, ID)).toEqual({ outcome: "done" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.commands).toEqual([
      ["set-option", "-p", "-t", "%2", "@tmux_ide_archived", ID],
      ["break-pane", "-d", "-s", "%2", "-t", "$1:"],
    ]);
  });

  it("only marks a pane that is alone", async () => {
    const { archive, sent, found } = rig([{ name: "1", stamp: "", zoomed: true, active: true }]);
    const pane = await found("1");
    expect(pane.place).toBeNull();
    await archive.archive(pane, ID);
    expect(sent[0]!.commands).toHaveLength(1);
  });

  it("knows which pane fills the window", async () => {
    const panes = named("123").map((pane) => ({
      ...pane,
      zoomed: true,
      active: pane.name === "3",
    }));
    const { archive, sent, found } = rig(panes);
    const behind = await found("2");
    expect(behind.place?.layouts[0]!.zoomed).toBe("pane.3");
    await archive.archive(behind, ID);
    expect(sent[0]!.commands.at(-1)).toEqual(["resize-pane", "-Z", "-t", "%3"]);
    const itself = await found("3");
    expect(itself.place?.layouts[0]!.zoomed).toBe("pane.3");
    await archive.archive(itself, ID);
    expect(sent[1]!.commands).toHaveLength(2);
  });

  it("keeps the arrangements with panes that were archived before it", async () => {
    const { found } = rig(named("34"));
    const before = [
      // Later, but first in the list.
      entry("2", 2, [layout("1234", null, "old"), layout("124"), layout("234")]),
      entry("1", 1, [layout("1234", null, "older"), layout("12345")]),
      entry("6", 3, [], { place: { windowId: "window.2", layouts: [layout("346")] } }),
      entry("7", 4, [layout("347")], { state: "ended" }),
    ];
    const { place } = await found("3", before);
    // Without 5, which is gone, and with the newest of the same panes.
    expect(place?.layouts.map((kept) => kept.layout)).toEqual(["old", "234", TILED]);
  });

  it("keeps them for the last pane of the window too, which doesn't move", async () => {
    const { archive, sent, found } = rig(named("2"));
    const pane = await found("2", [entry("1", 1, [layout("12")])]);
    expect(pane.place).toEqual({ windowId: "window.1", layouts: [layout("12")] });
    await archive.archive(pane, ID);
    expect(sent[0]!.commands).toHaveLength(1);
  });

  it("refuses a floating pane in each way that tmux writes one", async () => {
    const box = '"w":9,"h":9,"x":0,"y":0';
    const json = `{"V":2,"L":{"t":"v",${box},"c":[{"t":"p",${box},"i":0,"I":"%2"},{"t":"p",${box},"i":1,"z":0,"I":"%1"}]}}`;
    const text = "ab12,9x9,0,0[9x9,0,0,2,5x5,2,2,1]";
    for (const [written, reason] of [
      [json, "pane-floating"],
      [`${text}<5x5,2,2,1>`, "pane-floating"],
      [text, "zoomed-with-floating"],
    ] as const) {
      const panes = named("21").map((pane) => ({ ...pane, layout: written }));
      expect(await rig(panes).find("1")).toEqual({ outcome: "refused", reason });
    }
  });

  it.each([
    ["pane-missing", named("23")],
    ["pane-without-id", [{ name: "1" }, { name: "2", window: "2", id: "pane.1" }]],
    ["pane-without-id", [{ name: "1" }, { name: "2", id: "" }]],
    ["pane-without-id", [{ name: "1" }, { name: "2" }, { name: "3", id: "pane.2" }]],
    ["pane-without-id", named("12").map((pane) => ({ ...pane, stamp: "" }))],
    ["already-archived", [{ name: "1", mark: ID }]],
  ] satisfies [string, FakePane[]][])("refuses one with %s", async (reason, panes) => {
    expect(await rig(panes).find("1")).toEqual({ outcome: "refused", reason });
  });
});

describe("a list of panes", () => {
  const read = (output: string) =>
    createPaneArchive({
      listPanes: () => Promise.resolve(output),
      run: () => Promise.reject(new Error("not asked")),
    }).find({ sessionName: "work", paneId: "pane.1" }, []);
  const line = (id: string, paneId: string) =>
    ["$1", id, "@1", TILED, "0", "0", "1", paneId, "window.1", ""].join("\t");

  it("may have lines of a hook in it", async () => {
    const output = `hello\n\n${line("%1", "pane.1")}\na\tb\n${line("%2", "pane.2")}\n`;
    expect(await read(output)).toMatchObject({ moves: true });
  });

  it.each(["pane.\t2", "pane.\n2"])("is refused with %j for a neighbour", async (bad) => {
    expect(await read(`${line("%1", "pane.1")}\n${line("%2", bad)}`)).toEqual({
      ...{ outcome: "refused", reason: "unreadable" },
    });
  });
});

describe("restoring a pane", () => {
  const restore = async (panes: readonly FakePane[], name: string, entry_: ArchiveEntry) => {
    const { archive, sent } = rig(panes);
    expect(await archive.restore(entry_, "work")).toEqual({ outcome: "done" });
    expect(sent).toHaveLength(1);
    const [first, ...rest] = sent[0]!.commands;
    expect(first).toEqual(UNMARK(name));
    return rest.map((command) => command.join(" "));
  };

  it("joins, sorts, arranges and zooms, in one request", async () => {
    expect(
      await restore([...named("432"), AWAY("1")], "1", entry("1", 1, [layout("1234", "1")])),
    ).toEqual([
      "join-pane -d -s %1 -t %2",
      "swap-pane -d -s %1 -t %4",
      "swap-pane -d -s %2 -t %3",
      "select-layout -t @1 1234",
      "resize-pane -Z -t %1",
    ]);
  });

  it("takes the newest arrangement of the panes that are there", async () => {
    const layouts = [layout("123", null, "old"), layout("123", null, "new"), layout("12")];
    expect(await restore([...named("13"), AWAY("2")], "2", entry("2", 1, layouts))).toEqual([
      "join-pane -d -s %2 -t %1",
      "select-layout -t @1 new",
    ]);
  });

  it("goes beside an old neighbour when no arrangement fits", async () => {
    const layouts = [layout("1234")];
    expect(await restore([...named("514"), AWAY("3")], "3", entry("3", 1, layouts))).toEqual([
      "join-pane -d -s %3 -t %1",
    ]);
    expect(await restore([...named("54"), AWAY("3")], "3", entry("3", 1, layouts))).toEqual([
      "join-pane -d -s %3 -t %4",
      "swap-pane -d -s %3 -t %4",
    ]);
    expect(await restore([...named("56"), AWAY("3")], "3", entry("3", 1, layouts))).toEqual([
      "join-pane -d -s %3 -t %6",
    ]);
  });

  it("changes places with an archived pane that is alone in the window", async () => {
    const left = { name: "1", mark: "other" };
    expect(await restore([left, AWAY("2")], "2", entry("2", 1, [layout("12")]))).toEqual([
      "swap-pane -d -s %2 -t %1",
    ]);
  });

  it("joins an archived pane that has company", async () => {
    const left = [{ name: "1", mark: "other" }, { name: "3" }];
    expect(await restore([...left, AWAY("2")], "2", entry("2", 1, [layout("12")]))).toEqual([
      "join-pane -d -s %2 -t %1",
    ]);
  });

  it("moves nothing without a window to go back to", async () => {
    const place = [layout("12")];
    expect(await restore([AWAY("2")], "2", entry("2", 1, place))).toEqual([]);
    expect(
      await restore(
        [{ name: "1" }, { name: "3", window: "3", stamp: "window.1" }, AWAY("2")],
        "2",
        entry("2", 1, place),
      ),
    ).toEqual([]);
    const stayed = [{ name: "1" }, { name: "2", mark: ID }];
    expect(await restore(stayed, "2", entry("2", 1, place))).toEqual([]);
    expect(await restore([AWAY("2")], "2", entry("2", 1, [], { place: null }))).toEqual([]);
  });

  it("keeps the zoom of now, and not the one of then", async () => {
    const zoomedNow = named("13").map((pane) => ({
      ...pane,
      zoomed: true,
      active: pane.name === "3",
    }));
    const then = entry("2", 1, [layout("123", "1")]);
    const back = ["join-pane -d -s %2 -t %1", "select-layout -t @1 123"];
    expect(await restore([...zoomedNow, AWAY("2")], "2", then)).toEqual([
      ...back,
      "resize-pane -Z -t %3",
    ]);
    expect(await restore([...named("13"), AWAY("2")], "2", then)).toEqual(back);
    // A single pane couldn't keep it.
    const two = entry("2", 1, [layout("12", "1")]);
    expect((await restore([{ name: "1" }, AWAY("2")], "2", two)).at(-1)).toBe(
      "resize-pane -Z -t %1",
    );
  });

  it("stays where it is when its window is in another session too", async () => {
    const away = { ...AWAY("2"), sessions: 2 };
    const record = entry("2", 1, [layout("12")]);
    expect(await restore([{ name: "1" }, away], "2", record)).toEqual([]);
    // The window stays there with something in it.
    expect(await restore([{ name: "1" }, away, { ...away, name: "5" }], "2", record)).toHaveLength(
      2,
    );
    expect(await restore([{ name: "1", mark: "other" }, away], "2", record)).toHaveLength(1);
  });

  it("never goes beside a floating pane, nor by a layout with one of tmux 3.7", async () => {
    const floats = "ab12,9x9,0,0[9x9,0,0,1,5x5,2,2,3]<5x5,2,2,3>";
    const float = { name: "3", layout: floats };
    const record = entry("2", 1, [layout("132", null, floats)]);
    expect(await restore([{ name: "1", layout: floats }, float, AWAY("2")], "2", record)).toEqual([
      "join-pane -d -s %2 -t %1",
    ]);
    expect(await restore([float, AWAY("2")], "2", record)).toEqual([]);
    const archived = { name: "1", layout: floats, mark: "other" };
    expect(await restore([archived, float, AWAY("2")], "2", record)).toEqual([
      "swap-pane -d -s %2 -t %1",
    ]);
  });

  it("refuses a pane that isn't archived under this record", async () => {
    for (const mark of ["", "other"]) {
      const { archive, sent } = rig([{ name: "1", mark }]);
      expect(await archive.restore(entry("1", 1, []), "work")).toEqual({
        ...{ outcome: "refused", reason: "not-archived" },
      });
      expect(sent).toEqual([]);
    }
  });
});

describe("an outcome", () => {
  const marked = (tail: string) => (command: PaneCommand) =>
    command.commands[0]!.at(-1)!.split(" ")[0]! + tail;

  it("is refused only when tmux certainly did nothing", async () => {
    const refusal = new PaneCommandRefused("server-changed");
    const { archive, sent, found } = rig(named("12"), refusal);
    expect(await archive.archive(await found("1"), ID)).toEqual({
      ...{ outcome: "refused", reason: "server-changed", cause: refusal },
    });
    expect(sent).toHaveLength(1);
  });

  it("is unknown without an answer, and nothing is asked again", async () => {
    const late = Object.assign(new Error("late"), { code: "ETIMEDOUT", killed: true });
    const { archive, sent, found } = rig(named("12"), late);
    const outcome = await archive.archive(await found("1"), ID);
    expect(outcome).toEqual({ outcome: "unknown", cause: late });
    expect(sent).toHaveLength(1);
  });

  it("is what the mark says when a command or a hook failed", async () => {
    for (const [tail, outcome] of [
      [` pane.1 ${ID}`, "done"],
      [" pane.1 ", "unknown"],
      [` pane.2 ${ID}`, "unknown"],
    ] as const) {
      const sent: PaneCommand[] = [];
      const pane = await rig(named("12")).found("1");
      const archive = createPaneArchive({
        listPanes: () => Promise.reject(new Error("not asked")),
        run: (command) => {
          sent.push(command);
          return sent.length === 1
            ? Promise.reject(exited())
            : Promise.resolve(`from a hook\n${marked(tail)(command)}\nmore`);
        },
      });
      expect(await archive.archive(pane, ID), tail).toMatchObject({ outcome });
      // The second one only asks.
      expect(sent.map((command) => command.commands[0]![0])).toEqual([
        "set-option",
        "display-message",
      ]);
    }
    const { archive, found } = rig(named("12"), exited(), exited());
    expect(await archive.archive(await found("1"), ID)).toMatchObject({ outcome: "unknown" });
  });

  it("is a refusal when the panes can't be read", async () => {
    for (const [cause, reason] of [
      [new Error("late"), "unreadable"],
      [new PaneCommandRefused("session-missing"), "session-missing"],
    ] as const) {
      const archive = createPaneArchive({
        listPanes: () => Promise.reject(cause),
        run: () => Promise.reject(new Error("not asked")),
      });
      const refused = { outcome: "refused", reason, cause };
      expect(await archive.restore(entry("1", 1, []), "work")).toEqual(refused);
      expect(await archive.find({ sessionName: "work", paneId: "pane.1" }, [])).toEqual(refused);
    }
  });

  it("that is unknown is settled by the mark in a later list", () => {
    const server = { socketPath: "/tmp/t", pid: 5, startTime: 7 };
    const record = { id: ID, paneId: "pane.1", server };
    const settled = (names: Record<string, string>, more: Partial<PaneMarks> = {}) =>
      settledArchive(record, {
        ...{ server: { ...server }, complete: true },
        panes: Object.entries(names).map(([name, mark]) => ({ paneId: `pane.${name}`, mark })),
        ...more,
      });
    expect(settled({ 2: ID, 1: ID })).toBe("archived");
    expect(settled({ 2: ID, 1: "" })).toBe("not-archived");
    expect(settled({ 1: "x" })).toBe("not-archived");
    expect(settled({ 2: ID })).toBe("gone");
    for (const panes of [{}, { 1: "" }, { 1: ID }]) {
      expect(settled(panes, { complete: false })).toBe("not-known");
      for (const other of [{ socketPath: "/tmp/u" }, { pid: 6 }, { startTime: 8 }])
        expect(settled(panes, { server: { ...server, ...other } })).toBe("not-known");
    }
  });
});
