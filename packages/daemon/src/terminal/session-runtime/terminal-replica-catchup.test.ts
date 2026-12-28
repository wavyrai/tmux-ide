// #1000 follow-up: the parser's queue is bounded, and what a skip leaves out
// still has its effects. No tmux: the mirror is a stand-in that answers a cut.
import { afterEach, expect, it, vi } from "vitest";
import { widgetMarkerAnnouncement } from "@tmux-ide/contracts";
import type { MirrorSubscription } from "../mirror/mirror-service.ts";
import { daemonRemoteClipboardHub } from "../remote-bridge/clipboard-hub.ts";
import {
  BACKLOG_KEPT_UP_MS,
  BACKLOG_MAX_AGE_MS,
  BACKLOG_QUIET_MS,
  BACKLOG_RETRY_MS,
  BACKLOG_SKIP_HISTORY_ROWS,
  BACKLOG_SKIP_INTERVAL_MS,
  OutputBacklogBudget,
  daemonOutputBacklog,
} from "./output-backlog.ts";
import { COMMIT_TURN_MS, TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";
import {
  XtermTerminalInterpreterBackend,
  createXtermTerminalInterpreterBackend,
} from "./xterm-terminal-interpreter-backend.ts";
import {
  MB,
  COLS,
  ROWS,
  bytes,
  lineText,
  cutOf,
  manualClock,
  open as openPane,
  flood,
  deepScreen,
  deepCut,
  skipCut,
} from "./__tests__/catchup-pane.ts";

const reads = vi.hoisted(() => ({ rows: 0 }));
vi.mock("./xterm-row-projection.ts", async (load) => {
  const real = await load<typeof import("./xterm-row-projection.ts")>();
  return {
    ...real,
    projectXtermRow: (...args: Parameters<typeof real.projectXtermRow>) => {
      reads.rows += 1;
      return real.projectXtermRow(...args);
    },
  };
});

afterEach(() => void vi.restoreAllMocks());

/**
 * Every pane here has a clock of its own, `pane.clock`: how long a test waits
 * is then exact, and does not depend on how busy the machine is.
 */
const open = async (
  upstream: Partial<MirrorSubscription> = {},
  clock = manualClock(),
  limits?: OutputBacklogBudget | null,
) => ({ ...(await openPane(upstream, clock, limits)), clock });

it("asks for tmux's state once the queue passes its limit, and drops the queue at the cut", async () => {
  const pane = await open();
  for (let sent = 0; sent < 12; sent += 1) pane.output(flood(MB));
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  const started = performance.now();
  pane.answer(cutOf("tmux is here"));
  pane.output(" and after");
  const state = await pane.shows("tmux is here and after");
  // Parsing 12 MB of short lines takes seconds; dropping them does not.
  expect(state.history).toHaveLength(0);
  expect(performance.now() - started).toBeLessThan(5_000);
  await pane.owner.dispose();
});

it("does what the dropped output asked for, in order and once", async () => {
  const published = vi.spyOn(daemonRemoteClipboardHub, "publish");
  const pane = await open();
  const copy = (text: string) => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
  let images = 0;
  pane.owner.subscribeGraphics((state) => void (images = state.images.length));
  pane.output(`${copy("one")}\x1b_Ga=t,q=2,f=24,s=1,v=1,i=1;AAEC\x1b\\`);
  pane.output(flood(9 * MB));
  // Split inside the clipboard text, which then spans the cut.
  pane.output(copy("two") + copy("three").slice(0, 12));
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  pane.answer(cutOf("cut"));
  pane.output(`${copy("three").slice(12)}${copy("four")} done`);
  await pane.shows("cut done");
  expect(
    published.mock.calls.map(([event]) => (event.type === "clipboard.write" ? event.text : event)),
  ).toEqual(["one", "two", "three", "four"]);
  expect(images).toBe(1);
  await pane.owner.dispose();
});

it("draws the next output with the state the dropped output set", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.output("\x1b[0;1;31m\x1b]8;id=x;http://x.test\x1b\\\x1b(0\x1b[4 q");
  const character = bytes("漢");
  pane.output(character.subarray(0, 1));
  pane.answer(cutOf("P", { tabs: [3, 9] }));
  pane.output(character.subarray(1));
  pane.output("q\x1b(B\x1b]8;;\x1b\\\t|\x1b[0m\t|");
  const state = await pane.shows("P漢");
  const row = state.grid[0]!.cells;
  expect(
    row
      .map((cell) => cell.grapheme || (cell.width === 0 ? "" : " "))
      .join("")
      .trimEnd(),
  ).toBe(
    // Nine columns to the first stop after the text; none follows, so the end.
    `P漢─${" ".repeat(5)}|${" ".repeat(COLS - 11)}|`,
  );
  // Bold, for the link too; bold; neither.
  expect(row[1]).toMatchObject({ attributes: 1, foreground: { kind: "indexed", index: 1 } });
  expect(row[9]).toMatchObject({ attributes: 1, foreground: { kind: "indexed", index: 1 } });
  expect(row[COLS - 1]).toMatchObject({ attributes: 0, foreground: { kind: "default" } });
  expect(state.cursor).toMatchObject({ style: "underline", blink: false });
  await pane.owner.dispose();
});

it("restores a cursor saved in dropped output to the cut's cursor", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.output("\x1b[32m\x1b7\x1b[0m");
  pane.answer(cutOf("one\r\ntwo"));
  pane.output("\x1b[5;9Hfar\x1b8X");
  const state = await pane.shows("twoX");
  expect(state.grid[1]!.cells[3]).toMatchObject({ foreground: { kind: "indexed", index: 2 } });
  await pane.owner.dispose();
});

it("parses on when tmux's state cannot be placed, and asks again", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.answer(null);
  pane.output("kept");
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  await pane.clock.advance(BACKLOG_MAX_AGE_MS + 1);
  await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenCalledTimes(2), {
    timeout: 10_000,
  });
  pane.answer(null);
  const state = await pane.shows("kept");
  expect(state.history.length).toBeGreaterThan(4_000);
  await pane.owner.dispose();
}, 60_000);

it("falls back to the pausing recapture at the hard limit", async () => {
  const pane = await open();
  pane.requestStreamCut.mockReturnValue(false);
  for (let sent = 0; sent < 40; sent += 1) pane.output(flood(MB));
  expect(pane.reseed).toHaveBeenCalledExactlyOnceWith("parser-behind");
  pane.seed(cutOf("recaptured"));
  await pane.shows("recaptured");
  await pane.owner.dispose();
}, 60_000);

it("never asks for output that keeps up", async () => {
  const pane = await open();
  for (let sent = 0; sent < 40; sent += 1) {
    pane.output(flood(64 * 1024));
    await pane.settled();
    // Longer in all than output may wait, so what is parsed must not count.
    await pane.clock.advance(BACKLOG_MAX_AGE_MS / 10);
  }
  expect(pane.requestStreamCut).not.toHaveBeenCalled();
  await pane.owner.dispose();
}, 60_000);

it("keeps a widget whose marker was dropped with the queue", async () => {
  const pane = await open();
  const marker = widgetMarkerAnnouncement("markdown", { text: "x" });
  pane.output(flood(9 * MB));
  pane.output(marker.slice(0, 9));
  pane.output(marker.slice(9));
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  const line = marker.trim();
  const rows = Array.from({ length: Math.ceil(line.length / COLS) }, (_, at) =>
    line.slice(at * COLS, (at + 1) * COLS),
  );
  const cut = cutOf("");
  // As tmux captures it: one line, wrapped by the terminal.
  pane.answer({
    ...cut,
    seed: { type: "seed", data: bytes(line + "\r\n".repeat(ROWS - rows.length)) },
    cursor: { type: "cursor", x: 0, y: ROWS - 1 },
  });
  pane.output("after");
  const state = await pane.shows("after");
  expect(state.placements).toMatchObject([{ id: "markdown", kind: "widget" }]);
  await pane.owner.dispose();
});

it("tells a reader who scrolled up that the place is lost", async () => {
  const pane = await open();
  pane.output("old line\r\n".repeat(50));
  await vi.waitFor(async () => expect((await pane.read()).history.length).toBeGreaterThan(40), {
    timeout: 20_000,
  });
  const anchor = pane.owner.captureHistoryAnchor(pane.proof(), 3);
  if (anchor.status !== "captured") throw new Error(anchor.status);
  expect(pane.owner.resolveHistoryAnchor(pane.proof(), anchor.token)).toMatchObject({
    status: "resolved",
    historyIndex: 3,
  });
  pane.output(flood(9 * MB));
  pane.answer(cutOf("now"));
  await pane.shows("now");
  expect(pane.owner.resolveHistoryAnchor(pane.proof(), anchor.token)).toEqual({ status: "lost" });
  await pane.owner.dispose();
});

it.each(["closes", "faults"])(
  "frees its part of the daemon's limit when it %s",
  async (end) => {
    const pane = await open({}, manualClock(), null);
    const before = daemonOutputBacklog.bytes;
    pane.output(flood(6 * MB));
    expect(daemonOutputBacklog.bytes).toBeGreaterThan(before);
    if (end === "closes") await pane.owner.dispose();
    else {
      pane.output(flood(3 * MB));
      // This state breaks the parser; the fault takes the pane down with its queue.
      const scrolling = { top: 5, bottom: 99, origin: false };
      pane.answer(
        cutOf("x", { cursor: { type: "cursor", x: 0, y: 0, observedModes: { scrolling } } }),
      );
      pane.output(flood(6 * MB));
      await vi.waitFor(() => expect(pane.faults).toHaveLength(1), { timeout: 20_000 });
    }
    // A reply that comes late finds nothing to change.
    pane.answer(cutOf("late"));
    await vi.waitFor(() => expect(daemonOutputBacklog.bytes).toBe(0), { timeout: 10_000 });
    await pane.owner.dispose();
  },
  30_000,
);

it("reads a captured tab at the pane's own stops", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.answer(cutOf("a\tb\tc", { tabs: [3, 9], cursor: { type: "cursor", x: 0, y: 1 } }));
  pane.output("next");
  const state = await pane.shows("next");
  expect(lineText(state.grid[0]!)).toBe("a  b     c");
  await pane.owner.dispose();
});

it("frees the rest of a queue whose parser broke", async () => {
  const budget = new OutputBacklogBudget();
  const replica = new TerminalReplicaInterpreter({
    generation: "00000000-0000-4000-8000-000000000001",
    workspaceName: "work",
    semanticPaneId: "pane-a",
    incarnation: "test:0",
    initialRevision: 0,
    cols: COLS,
    rows: ROWS,
    backlogBudget: budget,
    onUpdate: () => undefined,
    backendFactory: (options) => {
      const backend = createXtermTerminalInterpreterBackend(options);
      backend.write = () => Promise.reject(new Error("broken"));
      return backend;
    },
  });
  const writes = Array.from({ length: 40 }, () =>
    replica.enqueue({ type: "write", data: flood(64 * 1024) }),
  );
  expect(budget.bytes).toBe(40 * 64 * 1024);
  const settled = await Promise.allSettled(writes);
  expect(settled.some(({ status }) => status === "rejected")).toBe(true);
  expect(budget.bytes).toBe(0);
});

/**
 * Calls `onSlice` after each slice, and counts the rows a commit itself reads.
 * A slice takes a whole turn of the pane's time: with a clock that stands still
 * the first turn would read everything, and nothing could come in between.
 */
function watchTurns(clock: ReturnType<typeof manualClock>) {
  const prototype = XtermTerminalInterpreterBackend.prototype;
  const { prepareHistory, project } = prototype;
  const seen = { inCommit: 0, onSlice: null as (() => void) | null };
  vi.spyOn(prototype, "prepareHistory").mockImplementation(function (
    this: XtermTerminalInterpreterBackend,
    previous,
    count,
  ) {
    const more = prepareHistory.call(this, previous, count);
    clock.pass(COMMIT_TURN_MS);
    seen.onSlice?.();
    return more;
  });
  vi.spyOn(prototype, "project").mockImplementation(function (
    this: XtermTerminalInterpreterBackend,
    previous,
    dirty,
  ) {
    const before = reads.rows;
    const result = project.call(this, previous, dirty);
    seen.inCommit = Math.max(seen.inCommit, reads.rows - before);
    return result;
  });
  return seen;
}

it("reads a cut's history over many turns, and places the output after it", async () => {
  const pane = await open();
  const seen = watchTurns(pane.clock);
  pane.output(flood(9 * MB));
  pane.answer(deepCut("cut"));
  let slices = 0;
  let turns = 0;
  let inTurn = false;
  seen.onSlice = () => {
    // Between two slices more output arrives; it belongs after the cut.
    slices += 1;
    if (!inTurn) setImmediate(() => void ((turns += 1), (inTurn = false)));
    inTurn = true;
    if (slices === 5) pane.output(" then");
    if (slices === 50) pane.output(" done");
  };
  const state = await pane.shows("cut then done");
  expect(slices).toBeGreaterThan(100);
  // Other work had its turn all along.
  expect(turns).toBeGreaterThan(50);
  expect(seen.inCommit).toBeLessThan(300);
  expect(state.history.map(lineText)).toEqual(
    Array.from({ length: 9_001 - ROWS }, (_, index) => `held ${index}`),
  );
  expect(pane.faults).toEqual([]);
  await pane.owner.dispose();
}, 60_000);

/** Runs `event` between two slices of a cut's history. */
async function duringSlices(event: (pane: Awaited<ReturnType<typeof open>>) => void) {
  const pane = await open();
  const seen = watchTurns(pane.clock);
  pane.output(flood(9 * MB));
  pane.answer(deepCut("cut"));
  await new Promise<void>((resolve) => {
    let slices = 0;
    seen.onSlice = () => {
      slices += 1;
      if (slices !== 5) return;
      event(pane);
      resolve();
    };
  });
  return pane;
}

it("closes a pane whose cut is still being read", async () => {
  const disposed = vi.spyOn(XtermTerminalInterpreterBackend.prototype, "dispose");
  const pane = await duringSlices(({ close }) => close());
  await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(3), { timeout: 20_000 });
  expect(pane.faults).toEqual([]);
}, 60_000);

it("does not publish a cut that a resize crossed while it was read", async () => {
  const pane = await duringSlices(({ resize }) => resize(COLS + 10));
  await vi.waitFor(() => expect(pane.reseed).toHaveBeenCalled(), { timeout: 20_000 });
  expect((await pane.read()).cols).toBe(COLS);
  pane.seed({ ...cutOf("wide"), reset: { type: "reset", cols: COLS + 10, rows: ROWS } });
  pane.output(" after");
  expect((await pane.shows("wide after")).cols).toBe(COLS + 10);
  expect(pane.faults).toEqual([]);
  await pane.owner.dispose();
}, 60_000);

it("faults the pane for a break in its feed while a cut is read, and shows no part of it", async () => {
  const pane = await duringSlices(({ fault }) => fault());
  await vi.waitFor(() => expect(pane.faults).toHaveLength(1), { timeout: 20_000 });
  await pane.owner.dispose();
}, 60_000);

it("skips again when the pane floods while its cut is read", async () => {
  const pane = await duringSlices(({ output }) => output(flood(28 * MB)));
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  // The interval to the next skip starts when the cut is read.
  await vi.waitFor(
    async () => {
      await pane.clock.advance(100);
      expect(pane.requestStreamCut).toHaveBeenCalledTimes(2);
    },
    { timeout: 20_000, interval: 1 },
  );
  pane.output("dropped");
  pane.answer(deepCut("second"));
  pane.output(" done");
  const state = await pane.shows("second done");
  expect(state.history).toHaveLength(9_001 - ROWS);
  await pane.owner.dispose();
}, 60_000);

/** The replica compares its history with tmux's this long after output. */
const HISTORY_CHECK_MS = 250;

it("does not call history missing while a cut is on its way to the parser", async () => {
  let answered = 0;
  const pane = await open({
    // tmux's size, read after the output that the cut below replaces.
    readHistorySize: async () => {
      answered += 1;
      if (answered === 1) setTimeout(() => pane.answer(deepCut("cut")), 0);
      return 9_001 - ROWS;
    },
  });
  pane.output(flood(9 * MB));
  await pane.clock.advance(HISTORY_CHECK_MS);
  expect(answered).toBe(1);
  await pane.shows("cut");
  // The check that found the cut in its way runs again after it.
  await pane.clock.advance(2 * HISTORY_CHECK_MS);
  expect(answered).toBeGreaterThan(1);
  expect(pane.reseed).not.toHaveBeenCalled();
  await pane.owner.dispose();
}, 60_000);

it("does every copy around the end of a captured alternate screen, without a pause", async () => {
  const published = vi.spyOn(daemonRemoteClipboardHub, "publish");
  const copy = (text: string) => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
  const pane = await open();
  pane.output(`\x1b[?1049h${copy("one")}`);
  pane.output(flood(9 * MB));
  const full = cutOf("full screen");
  pane.answer({ ...full, cursor: { ...full.cursor, observedModes: { alternateScreen: true } } });
  await pane.shows("full screen");
  // More than one batch: the second finds the parser waiting for its capture.
  pane.output(`\x1b[?1049l${"line\r\n".repeat(60_000)}${copy("two")}`);
  await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenCalledTimes(2), {
    timeout: 20_000,
  });
  pane.output(copy("three"));
  pane.answer(null);
  pane.output(copy("four"));
  await pane.clock.advance(BACKLOG_RETRY_MS);
  await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenCalledTimes(3), {
    timeout: 20_000,
  });
  pane.answer(cutOf("shell"));
  pane.output(`${copy("five")} done`);
  await pane.shows("shell done");
  expect(
    published.mock.calls.map(([event]) => (event.type === "clipboard.write" ? event.text : event)),
  ).toEqual(["one", "two", "three", "four", "five"]);
  expect(pane.reseed).not.toHaveBeenCalled();
  await pane.owner.dispose();
}, 60_000);

it("captures few rows in a flood, and tmux's whole history once after it", async () => {
  const clock = manualClock();
  const pane = await open({ readHistorySize: async () => 9_001 - ROWS }, clock);
  const asked = () => pane.requestStreamCut.mock.calls.map(([rows]) => rows);
  pane.output(flood(9 * MB));
  pane.answer(skipCut("first"));
  expect((await pane.shows("first")).history).toHaveLength(BACKLOG_SKIP_HISTORY_ROWS);
  // Still flooding: the next skip comes before the history is asked for.
  await clock.advance(150);
  expect(asked()).toHaveLength(1);
  pane.output(flood(28 * MB));
  await clock.advance(BACKLOG_SKIP_INTERVAL_MS);
  await vi.waitFor(() => expect(asked()).toHaveLength(2), { timeout: 20_000 });
  pane.answer(skipCut("second"));
  await pane.shows("second");
  await clock.advance(2 * BACKLOG_QUIET_MS);
  expect(asked()).toHaveLength(3);
  expect(asked().slice(0, 2)).toEqual([BACKLOG_SKIP_HISTORY_ROWS, BACKLOG_SKIP_HISTORY_ROWS]);
  // Once, however long tmux takes to answer.
  await clock.advance(700);
  expect(asked()).toHaveLength(3);
  // A refused one is asked again, and output that follows is not lost.
  pane.answer(null);
  await clock.advance(BACKLOG_QUIET_MS);
  expect(asked()).toHaveLength(4);
  expect(asked().slice(2)).toEqual([10_000, 10_000]);
  const whole = deepCut("second");
  pane.answer({ ...whole, cursor: { ...whole.cursor, historySize: 9_001 - ROWS } });
  pane.output(" done");
  const state = await pane.shows("second done");
  expect(state.history.map(lineText)).toEqual(
    Array.from({ length: 9_001 - ROWS }, (_, index) => `held ${index}`),
  );
  await clock.advance(800);
  expect(asked()).toHaveLength(4);
  // The history check knew at every step what the replica left out.
  expect(pane.reseed).not.toHaveBeenCalled();
  await pane.owner.dispose();
}, 60_000);

it("reads the history of a pane that keeps printing, once it has kept up", async () => {
  const clock = manualClock();
  const pane = await open({}, clock);
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  await pane.shows("cut");
  const since = clock.now();
  while (pane.requestStreamCut.mock.calls.length < 2 && clock.now() - since < 10_000) {
    const { revision } = pane.proof();
    pane.output(".");
    // Drawn before time goes on: this pane keeps up. `settled` is too early for
    // that on a slow machine: it only says that the parser took the bytes.
    await vi.waitFor(() => expect(pane.proof().revision).toBeGreaterThan(revision), {
      timeout: 20_000,
      interval: 1,
    });
    await clock.advance(50);
  }
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
  expect(clock.now() - since).toBeGreaterThanOrEqual(BACKLOG_KEPT_UP_MS);
  expect(clock.now() - since).toBeLessThanOrEqual(BACKLOG_KEPT_UP_MS + 2 * BACKLOG_QUIET_MS);
  await pane.owner.dispose();
}, 60_000);

it("leaves the skipped history in tmux while a full-screen program runs", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  pane.output("\x1b[?1049heditor");
  await pane.shows("editor");
  await pane.clock.advance(1_500);
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  pane.output("\x1b[?1049l");
  await pane.shows("cut");
  await pane.clock.advance(2 * BACKLOG_QUIET_MS);
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
  await pane.owner.dispose();
}, 60_000);

it("waits for its turn to read the history", async () => {
  const pane = await open();
  const turn = vi.spyOn(pane.budget, "takeHistoryTurn").mockReturnValue(false);
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  await pane.shows("cut");
  await pane.clock.advance(3 * BACKLOG_QUIET_MS);
  expect(turn.mock.calls.length).toBeGreaterThan(1);
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  turn.mockReturnValue(true);
  await pane.clock.advance(BACKLOG_QUIET_MS);
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
  await pane.owner.dispose();
}, 60_000);

it("draws no output that follows a resize before the capture at the new size", async () => {
  const published = vi.spyOn(daemonRemoteClipboardHub, "publish");
  const pane = await open();
  pane.output(" before");
  pane.resize(COLS + 10);
  pane.output(` after\x1b]52;c;${Buffer.from("copied").toString("base64")}\x07`);
  const state = await pane.shows("before");
  await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(1), { timeout: 20_000 });
  expect(lineText(state.grid[0]!)).toBe("start before");
  expect(lineText((await pane.read()).grid[0]!)).toBe("start before");
  await pane.owner.dispose();
});

it("reads the history behind a full-screen program over many turns too", async () => {
  const pane = await open();
  const seen = watchTurns(pane.clock);
  pane.output(flood(9 * MB));
  const cut = deepCut("full screen");
  pane.answer({ ...cut, cursor: { ...cut.cursor, observedModes: { alternateScreen: true } } });
  const state = await pane.shows("full screen");
  expect(state.modes.alternateScreen).toBe(true);
  expect(state.history).toHaveLength(9_001 - ROWS);
  expect(seen.inCommit).toBeLessThan(300);
  await pane.owner.dispose();
}, 60_000);

const copyOf = (text: string) => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
const copies = () => {
  const published = vi.spyOn(daemonRemoteClipboardHub, "publish");
  return () =>
    published.mock.calls.map(([event]) => (event.type === "clipboard.write" ? event.text : event));
};

it.each([
  ["ends after the cut", "", 0],
  ["ends in dropped output", "", 9 * MB],
  ["starts in dropped output and ends after the cut", "dropped", 9 * MB],
])("does a copy once that the parser had begun and that %s", async (_where, begins, dropped) => {
  const copied = copies();
  const pane = await open();
  const [head, tail] = [copyOf("a long copy").slice(0, 12), copyOf("a long copy").slice(12)];
  if (begins) pane.output(flood(dropped));
  pane.output(`before${head}`);
  if (!begins) await pane.shows("before");
  if (!begins && dropped) {
    pane.output(tail);
    pane.output(flood(dropped));
  }
  pane.answer(cutOf("cut"));
  if (begins || !dropped) pane.output(tail);
  pane.output(`${copyOf("next")} done`);
  await pane.shows("cut done");
  expect(copied()).toEqual(["a long copy", "next"]);
  await pane.owner.dispose();
});

it("keeps the other character set and a blinking cursor of dropped output", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.output("\x1b)0\x1b[3 q");
  pane.answer(cutOf("P"));
  pane.output("\x0eq\x0fq");
  const state = await pane.shows("P─q");
  expect(state.cursor).toMatchObject({ style: "underline", blink: true });
  await pane.owner.dispose();
});

it("shows nothing of a synchronized update that was open at the cut until it ends", async () => {
  const copied = copies();
  const pane = await open();
  pane.output("\x1b[?2026h");
  pane.output(flood(9 * MB));
  pane.answer(cutOf("cut", { synchronizedOutput: true }));
  await pane.shows("cut");
  pane.output(` half${copyOf("parsed")}`);
  await vi.waitFor(() => expect(copied()).toEqual(["parsed"]), { timeout: 20_000 });
  await pane.clock.advance(60);
  expect(lineText((await pane.read()).grid[0]!)).toBe("cut");
  pane.output(" whole\x1b[?2026l");
  await pane.shows("cut half whole");
  await pane.owner.dispose();
});

it("drops the images on the screen, which dropped output scrolled by an unknown distance", async () => {
  const pane = await open();
  pane.output("\x1b_Ga=T,q=2,f=24,s=1,v=1,i=1,c=2,r=1;AAEC\x1b\\");
  let placed = 0;
  pane.owner.subscribeGraphics((state) => void (placed = state.placements.length));
  await vi.waitFor(() => expect(placed).toBe(1), { timeout: 20_000 });
  pane.output(flood(9 * MB));
  pane.answer(cutOf("cut"));
  await pane.shows("cut");
  expect(placed).toBe(0);
  await pane.owner.dispose();
});

it("neither asks for a cut nor takes one while a pausing capture is on its way", async () => {
  const copied = copies();
  const pane = await open();
  pane.output(flood(9 * MB));
  expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
  pane.resize(COLS - 10);
  pane.resize(COLS);
  await vi.waitFor(() => expect(pane.reseed).toHaveBeenCalledWith("geometry"), { timeout: 20_000 });
  const seen = async () => (await pane.read()).grid.map(lineText).join("");
  pane.answer(cutOf("late"));
  // Behind the cut, so the cut had its chance once this is copied.
  pane.output(copyOf("parsed"));
  await vi.waitFor(() => expect(copied()).toEqual(["parsed"]), { timeout: 20_000 });
  await pane.clock.advance(300);
  expect(await seen()).not.toContain("late");
  pane.requestStreamCut.mockClear();
  pane.output(flood(9 * MB));
  await pane.clock.advance(BACKLOG_SKIP_INTERVAL_MS + 100);
  expect(pane.requestStreamCut).not.toHaveBeenCalled();
  pane.seed(cutOf("recaptured"));
  await pane.shows("recaptured");
  await pane.owner.dispose();
}, 60_000);

/** A pane after a flood, whose history the skip cut to `held` rows of `whole`. */
async function shortened(
  upstream: Partial<MirrorSubscription> = {},
  clock?: ReturnType<typeof manualClock>,
) {
  const pane = await open(upstream, clock);
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  await pane.shows("cut");
  return pane;
}

it("keeps a reader's place when the rest of the history arrives", async () => {
  const pane = await shortened();
  const index = 100;
  const line = lineText((await pane.read()).history[index]!);
  const before = pane.proof();
  const anchor = pane.owner.captureHistoryAnchor(before, index);
  if (anchor.status !== "captured") throw new Error(anchor.status);
  await pane.clock.advance(2 * BACKLOG_QUIET_MS);
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
  // Two lines arrive before tmux answers, and the capture holds them too. The
  // second is parsed with the first just published and more output behind the
  // cut, so its own publication is put off.
  const published = new Promise<void>((resolve) => {
    void pane.owner.subscribe((update) => {
      if (update.type === "terminal.patch") resolve();
    });
  });
  pane.output("\r\nnew one");
  await published;
  pane.output("\r\nnew two");
  pane.answer({ ...deepCut("cut\r\nnew one\r\nnew two"), cursor: deepCut("new two").cursor });
  pane.output(" and on");
  const state = await vi.waitFor(
    async () => {
      const now = await pane.read();
      expect(now.history.length).toBeGreaterThan(9_000 - ROWS);
      return now;
    },
    { timeout: 20_000 },
  );
  const place = pane.owner.resolveHistoryAnchor(pane.proof(), anchor.token);
  if (place.status !== "resolved") throw new Error(place.status);
  expect(place.historyIndex).toBeGreaterThan(8_000);
  expect(lineText(state.history[place.historyIndex]!)).toBe(line);
  // A client that has not seen the new rows yet still names a row by the old ones.
  const late = pane.owner.captureHistoryAnchor(before, index);
  if (late.status !== "captured") throw new Error(late.status);
  expect(pane.owner.resolveHistoryAnchor(pane.proof(), late.token)).toEqual(place);
  await pane.owner.dispose();
}, 60_000);

it.each<[string, (line: string, fromEnd: number) => string, string]>([
  [
    "the history is another one",
    (line, fromEnd) => (fromEnd < ROWS ? line : `other ${fromEnd}`),
    "stale",
  ],
  // The reader's row alone: row 100 of 256, so 155 rows and the screen are below it.
  ["the row is", (line, fromEnd) => (fromEnd === 155 + ROWS ? "other" : line), "captured"],
])(
  "does not keep a place when %s",
  async (_what, change, late) => {
    const pane = await shortened();
    const before = pane.proof();
    const anchor = pane.owner.captureHistoryAnchor(before, 100);
    if (anchor.status !== "captured") throw new Error(anchor.status);
    await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000), {
      timeout: 20_000,
    });
    const lines = deepScreen("cut").split("\r\n");
    const other = lines.map((line, index) => change(line, lines.length - 1 - index));
    pane.answer({ ...deepCut("cut"), seed: { type: "seed", data: bytes(other.join("\r\n")) } });
    await vi.waitFor(async () => expect((await pane.read()).history).toHaveLength(9_001 - ROWS), {
      timeout: 20_000,
    });
    expect(pane.owner.resolveHistoryAnchor(pane.proof(), anchor.token)).toEqual({ status: "lost" });
    // Nor may the old history name a row, unless the new one continues it.
    expect(pane.owner.captureHistoryAnchor(before, 101).status).toBe(late);
    await pane.owner.dispose();
  },
  60_000,
);

it.each<[string, (pane: Awaited<ReturnType<typeof open>>) => unknown]>([
  ["opens the pane", (pane) => pane.owner.subscribe(() => undefined)],
  ["scrolls up", (pane) => pane.owner.captureHistoryAnchor(pane.proof(), 100)],
  ["copies", (pane) => pane.owner.captureNativeBacking()],
  ["shows the pane or loads older rows", (pane) => pane.owner.wantHistory()],
])(
  "reads the rest of the history at once for a person who %s",
  async (_does, act) => {
    // A clock of its own: on a slow machine the pane would count as quiet, and
    // the history would be read without the person.
    const clock = manualClock();
    const pane = await shortened(
      { captureNativeBacking: async () => ({ status: "changed" }) },
      clock,
    );
    await clock.advance(100);
    expect(pane.requestStreamCut).toHaveBeenCalledTimes(1);
    const askedAfter = async (times: number) => {
      const since = clock.now();
      while (pane.requestStreamCut.mock.calls.length < times && clock.now() - since < 1_000) {
        // Drawn before time goes on: the pane still prints, and keeps up.
        pane.output(".");
        await pane.settled();
        await clock.advance(5);
      }
      expect(pane.requestStreamCut).toHaveBeenCalledTimes(times);
      expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
      return clock.now() - since;
    };
    await act(pane);
    expect(await askedAfter(2)).toBeLessThan(BACKLOG_QUIET_MS);
    // A refused read is asked again soon, not when the pane is next quiet.
    for (let refused = 1; refused <= 4; refused += 1) {
      pane.answer(null);
      expect(await askedAfter(2 + refused)).toBeLessThan(BACKLOG_QUIET_MS);
    }
    await pane.owner.dispose();
  },
  60_000,
);

it("captures the whole history at the next skip for a person who reads back in a flood", async () => {
  const clock = manualClock();
  const pane = await shortened({}, clock);
  // tmux does not answer yet, and the flood goes on.
  vi.spyOn(pane.budget, "takeHistoryTurn").mockReturnValue(false);
  pane.owner.wantHistory();
  await clock.advance(BACKLOG_SKIP_INTERVAL_MS);
  pane.output(flood(9 * MB));
  expect(pane.requestStreamCut.mock.calls).toEqual([[BACKLOG_SKIP_HISTORY_ROWS], [10_000]]);
  pane.answer(deepCut("whole"));
  await pane.shows("whole");
  // Once: the next flood's skips are short again.
  await clock.advance(BACKLOG_SKIP_INTERVAL_MS);
  pane.output(flood(9 * MB));
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(BACKLOG_SKIP_HISTORY_ROWS);
  await pane.owner.dispose();
}, 60_000);

it("asks for half the history when a capture is too large, and gives up at the fewest", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  pane.answer(
    cutOf("skipped", {
      cursor: { type: "cursor", x: 7, y: 0, historySize: 9_000 },
      historyRows: 256,
    }),
  );
  await pane.shows("skipped");
  const rows = () => pane.requestStreamCut.mock.calls.map(([asked]) => asked);
  const halves = [10_000, 5_000, 2_500, 1_250, 625, 312, 256];
  for (const most of halves) {
    await pane.clock.advance(BACKLOG_QUIET_MS);
    expect(rows().at(-1)).toBe(most);
    pane.tooLarge();
  }
  await pane.clock.advance(4 * BACKLOG_QUIET_MS);
  expect(rows()).toEqual([BACKLOG_SKIP_HISTORY_ROWS, ...halves]);
  expect(pane.reseed).not.toHaveBeenCalled();
  expect(pane.faults).toEqual([]);
  await pane.owner.dispose();
}, 20_000);

it("keeps an image drawn after the flood where it is when the history arrives", async () => {
  const pane = await open();
  let placements: readonly { readonly row: number; readonly column: number }[] = [];
  pane.owner.subscribeGraphics((state) => void (placements = state.placements));
  const placed = () => placements.map(({ row, column }) => [row, column]);
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  await pane.shows("cut");
  pane.output("\x1b_Ga=T,q=2,f=24,s=1,v=1,i=1,c=2,r=1;AAEC\x1b\\ img");
  await pane.shows("img");
  expect(placed()).toEqual([[ROWS - 1, 3]]);
  await pane.clock.advance(2 * BACKLOG_QUIET_MS);
  expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000);
  // Output tmux had already applied is drawn first, and moves the image up.
  pane.output("\r\nmore");
  pane.answer(deepCut("more"));
  await vi.waitFor(async () => expect((await pane.read()).history.length).toBeGreaterThan(8_000), {
    timeout: 20_000,
  });
  expect(placed()).toEqual([[ROWS - 2, 3]]);
  pane.output("\r\nlast");
  await pane.shows("last");
  expect(placed()).toEqual([[ROWS - 3, 3]]);
  await pane.owner.dispose();
}, 60_000);
