// #1000 follow-up: the parser's queue is bounded, and what a skip leaves out
// still has its effects. No tmux: the mirror is a stand-in that answers a cut.
import { afterEach, expect, it, vi } from "vitest";
import { widgetMarkerAnnouncement, type TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import type { MirrorLayoutEvent, MirrorPaneEvent } from "../mirror/events.ts";
import type { MirrorService, MirrorSubscription } from "../mirror/mirror-service.ts";
import type { MirrorStreamCut } from "../mirror/stream-cut.ts";
import { daemonRemoteClipboardHub } from "../remote-bridge/clipboard-hub.ts";
import {
  BACKLOG_SKIP_INTERVAL_MS,
  OutputBacklogBudget,
  daemonOutputBacklog,
} from "./output-backlog.ts";
import type { HistoryAnchorProof } from "./history-anchor-owner.ts";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";
import { SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";

const MB = 1024 * 1024;
const COLS = 40;
const ROWS = 6;
const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
const lineText = (row: TerminalReplicaSnapshot["grid"][number]) =>
  row.cells
    .map((cell) => cell.grapheme || " ")
    .join("")
    .trimEnd();

afterEach(() => void vi.restoreAllMocks());

function cutOf(screen: string, over: Partial<MirrorStreamCut> = {}): MirrorStreamCut {
  const lines = screen.split("\r\n");
  return {
    reset: { type: "reset", cols: COLS, rows: ROWS },
    seed: { type: "seed", data: bytes(screen + "\r\n".repeat(ROWS - lines.length)) },
    cursor: { type: "cursor", x: lines.at(-1)!.length, y: lines.length - 1 },
    tabs: null,
    synchronizedOutput: false,
    ...over,
  };
}

const layout: MirrorLayoutEvent = {
  type: "layout",
  session: "work",
  semanticWindowId: "window",
  windowName: "window",
  currentWindow: true,
  cols: COLS,
  rows: ROWS,
  zoomed: false,
  paneBorderStatus: "off",
  panes: [
    {
      semanticPaneId: "pane-a",
      displayName: null,
      displayNameSource: null,
      left: 0,
      top: 0,
      width: COLS,
      height: ROWS,
      active: true,
    },
  ],
};

async function open() {
  let emit!: (event: MirrorPaneEvent) => void;
  const requestStreamCut = vi.fn<(rows: number) => boolean>(() => true);
  const reseed = vi.fn();
  const mirror = {
    subscribe: async (request: Parameters<MirrorService["subscribe"]>[0]) => {
      request.onLayout?.(layout);
      emit = request.onEvent;
      return {
        requestStreamCut,
        reseed,
        freeze: () => undefined,
        close: async () => undefined,
      } as unknown as MirrorSubscription;
    },
  } as unknown as MirrorService;
  const faults: unknown[] = [];
  const owner = new SessionRuntimeTerminalReplicaOwner(
    "00000000-0000-4000-8000-000000000001",
    "work",
    "pane-a",
    mirror,
    {
      incarnation: "test:0",
      initialRevision: 0,
      onFault: (error) => void faults.push(error),
    },
  );
  const seed = (cut: MirrorStreamCut) => [cut.reset, cut.seed, cut.cursor].forEach((e) => emit(e));
  await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
  seed(cutOf("start"));
  let snapshot!: TerminalReplicaSnapshot;
  let proof!: HistoryAnchorProof;
  const read = async () => {
    const late = await owner.subscribe((update) => {
      if (update.type === "terminal.seed") snapshot = update.snapshot;
    });
    await late.close();
    return snapshot;
  };
  await owner.subscribe((update) => {
    const { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash } = update;
    proof = { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash };
  });
  // No skip right after a capture, the first one included.
  await new Promise((resolve) => setTimeout(resolve, BACKLOG_SKIP_INTERVAL_MS + 50));
  const output = (data: string | Uint8Array) =>
    emit({ type: "delta", data: typeof data === "string" ? bytes(data) : data });
  return {
    owner,
    faults,
    proof: () => proof,
    requestStreamCut,
    reseed,
    seed,
    output,
    read,
    answer: (cut: MirrorStreamCut | null) => emit({ type: "cut", cut }),
    async shows(text: string) {
      await vi.waitFor(
        async () => expect((await read()).grid.map(lineText).join("\n")).toContain(text),
        {
          timeout: 20_000,
          interval: 20,
        },
      );
      return read();
    },
  };
}

const flood = (length: number) => new Uint8Array(Buffer.alloc(length, "a line of output\r\n"));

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
  // Bold and the link's underline; bold alone; neither.
  expect(row[1]).toMatchObject({ attributes: 1 | 8, foreground: { kind: "indexed", index: 1 } });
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
  await vi.waitFor(() => expect(pane.requestStreamCut.mock.calls.length).toBeGreaterThan(1), {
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
    await pane.read();
    await new Promise((resolve) => setTimeout(resolve, 5));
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
  await vi.waitFor(async () => expect((await pane.read()).history.length).toBeGreaterThan(40));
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
    const pane = await open();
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
      await vi.waitFor(() => expect(pane.faults).toHaveLength(1));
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
