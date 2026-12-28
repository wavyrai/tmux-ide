// Test support for the catch-up tests: a pane whose mirror is a stand-in, and
// the captures it answers a cut with. No tmux.
import { expect, vi, type Mock } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import type { MirrorLayoutEvent, MirrorPaneEvent } from "../../mirror/events.ts";
import type { MirrorService, MirrorSubscription } from "../../mirror/mirror-service.ts";
import type { MirrorStreamCut } from "../../mirror/stream-cut.ts";
import {
  BACKLOG_SKIP_HISTORY_ROWS,
  BACKLOG_SKIP_INTERVAL_MS,
  OutputBacklogBudget,
  daemonOutputBacklog,
} from "../output-backlog.ts";
import type { HistoryAnchorProof } from "../history-anchor-owner.ts";
import { SYSTEM_SESSION_RUNTIME_SCHEDULER } from "../runtime-scheduler.ts";
import { SessionRuntimeTerminalReplicaOwner } from "../terminal-replica-owner.ts";

export const MB = 1024 * 1024;
export const COLS = 40;
export const ROWS = 6;
export const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
export const lineText = (row: TerminalReplicaSnapshot["grid"][number]) =>
  row.cells
    .map((cell) => cell.grapheme || " ")
    .join("")
    .trimEnd();

export function cutOf(screen: string, over: Partial<MirrorStreamCut> = {}): MirrorStreamCut {
  const lines = screen.split("\r\n");
  return {
    reset: { type: "reset", cols: COLS, rows: ROWS },
    seed: { type: "seed", data: bytes(screen + "\r\n".repeat(ROWS - lines.length)) },
    cursor: { type: "cursor", x: lines.at(-1)!.length, y: lines.length - 1 },
    tabs: null,
    synchronizedOutput: false,
    historyRows: 10_000,
    ...over,
  };
}

export const layout: MirrorLayoutEvent = {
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

/** Time that passes only when the test says so; parsing still takes real turns. */
export function manualClock() {
  let now = 0;
  const timers = new Set<{ readonly due: number; readonly task: () => void }>();
  const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => now,
    scheduler: {
      ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
      nowMs: () => now,
      timer: (task: () => void, delayMs: number) => {
        const timer = { due: now + delayMs, task };
        timers.add(timer);
        return { cancel: () => void timers.delete(timer) };
      },
    },
    /** Time that work itself takes; a timer due by then runs at the next `advance`. */
    pass: (ms: number) => void (now += ms),
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        await settle();
        const next = [...timers]
          .filter(({ due }) => due <= until)
          .sort((left, right) => left.due - right.due)[0];
        if (!next) break;
        now = Math.max(now, next.due);
        timers.delete(next);
        next.task();
      }
      now = until;
    },
  };
}

/**
 * `limits`: what the pane's queue counts against, null for the daemon's own.
 * Those also hold when a pane may next read its history, on the real clock, so
 * a pane with a manual clock gets its own.
 */
export async function open(
  upstream: Partial<MirrorSubscription> = {},
  clock?: ReturnType<typeof manualClock>,
  limits: OutputBacklogBudget | null = clock ? new OutputBacklogBudget() : null,
) {
  let emit!: (event: MirrorPaneEvent) => void;
  let relayout!: (event: MirrorLayoutEvent) => void;
  const requestStreamCut: Mock<(rows: number) => boolean> = vi.fn(() => true);
  const reseed: Mock = vi.fn();
  const mirror = {
    subscribe: async (request: Parameters<MirrorService["subscribe"]>[0]) => {
      relayout = request.onLayout!;
      relayout(layout);
      emit = request.onEvent;
      return {
        requestStreamCut,
        reseed,
        freeze: () => undefined,
        close: async () => undefined,
        ...upstream,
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
      ...(clock ? { scheduler: clock.scheduler } : {}),
      ...(limits ? { backlogBudget: limits } : {}),
      onFault: (error) => void faults.push(error),
    },
  );
  const seed = (cut: MirrorStreamCut) => [cut.reset, cut.seed, cut.cursor].forEach((e) => emit(e));
  await vi.waitFor(() => expect(emit).toBeTypeOf("function"));
  seed(cutOf("start"));
  let snapshot!: TerminalReplicaSnapshot;
  let proof!: HistoryAnchorProof;
  const read = async () => {
    // Looking at the pane must not fetch its history, as a person opening it does.
    const quiet = Object.assign(owner, { wantHistory: () => undefined });
    const late = await owner
      .subscribe((update) => {
        if (update.type === "terminal.seed") snapshot = update.snapshot;
      })
      .finally(() => void delete (quiet as Partial<typeof quiet>).wantHistory);
    await late.close();
    return snapshot;
  };
  await owner.subscribe((update) => {
    const { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash } = update;
    proof = { workspaceName, semanticPaneId, generation, incarnation, revision, stateHash };
  });
  // No skip right after a capture, the first one included.
  if (clock) await clock.advance(BACKLOG_SKIP_INTERVAL_MS + 50);
  else await new Promise((resolve) => setTimeout(resolve, BACKLOG_SKIP_INTERVAL_MS + 50));
  const output = (data: string | Uint8Array) =>
    emit({ type: "delta", data: typeof data === "string" ? bytes(data) : data });
  const budget = limits ?? daemonOutputBacklog;
  return {
    owner,
    budget,
    faults,
    proof: () => proof,
    requestStreamCut,
    reseed,
    seed,
    output,
    read,
    /** Every byte sent so far is parsed. */
    settled: () => vi.waitFor(() => expect(budget.bytes).toBe(0), { timeout: 20_000, interval: 1 }),
    answer: (cut: MirrorStreamCut | null) => emit({ type: "cut", cut }),
    unavailable: () => emit({ type: "cut", cut: null, unavailable: true }),
    tooLarge: () => emit({ type: "cut", cut: null, failed: true }),
    close: () => emit({ type: "closed" }),
    fault: () => emit({ type: "fault", reason: "native-recovery-failed" }),
    resize: (cols: number) =>
      relayout({ ...layout, cols, panes: [{ ...layout.panes[0]!, width: cols }] }),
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

export const flood = (length: number) =>
  new Uint8Array(Buffer.alloc(length, "a line of output\r\n"));

export const deepScreen = (last: string) =>
  [...Array.from({ length: 9_000 }, (_, index) => `held ${index}`), last].join("\r\n");
/** A cut whose capture holds `lines` of history above the screen. */
export const deepCut = (last: string): MirrorStreamCut => ({
  ...cutOf(""),
  seed: { type: "seed", data: bytes(deepScreen(last)) },
  cursor: { type: "cursor", x: last.length, y: ROWS - 1, historyLimit: 10_000 },
});

/** What a skip captures: the newest rows of a history of 9,000. */
export function skipCut(last: string): MirrorStreamCut {
  const rows = BACKLOG_SKIP_HISTORY_ROWS + ROWS;
  const lines = Array.from({ length: rows - 1 }, (_, index) => `held ${9_000 - rows + 1 + index}`);
  return {
    ...cutOf(""),
    seed: { type: "seed", data: bytes([...lines, last].join("\r\n")) },
    cursor: {
      type: "cursor",
      x: last.length,
      y: ROWS - 1,
      historyLimit: 10_000,
      historySize: 9_001 - ROWS,
    },
    historyRows: BACKLOG_SKIP_HISTORY_ROWS,
  };
}
