// #1000: a flood must not hold the daemon's only thread. The bounds are counts
// of work per turn, not milliseconds, so a slow machine can't fail them.
import { afterEach, expect, it, vi } from "vitest";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";
import type { TerminalInterpreterBackendFactory } from "./terminal-interpreter-backend.ts";
import type { SessionRuntimeScheduler } from "./runtime-scheduler.ts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const generation = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();
const COLS = 60;
const LINES = 6_000;

afterEach(() => void vi.restoreAllMocks());

function open(scheduler?: SessionRuntimeScheduler) {
  const parsed: { bytes: number; lines: number }[] = [];
  const backendFactory: TerminalInterpreterBackendFactory = (options) => {
    const delegate = createXtermTerminalInterpreterBackend(options);
    return new Proxy(delegate, {
      get(target, property) {
        if (property === "write")
          return (data: Uint8Array | string) => {
            const text = Buffer.from(data as Uint8Array);
            parsed.push({ bytes: text.length, lines: text.toString("latin1").split("\n").length });
            return target.write(data);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const interpreter = new TerminalReplicaInterpreter({
    generation,
    workspaceName: "workspace",
    semanticPaneId: "pane-a",
    incarnation: `${generation}:0`,
    cols: COLS,
    rows: 20,
    scrollback: 50_000,
    backendFactory,
    ...(scheduler ? { scheduler } : {}),
    onUpdate: () => {},
  });
  const seed = () =>
    interpreter.enqueue({
      type: "reseed",
      cols: COLS,
      rows: 20,
      chunks: [encoder.encode("")],
      cursor: { x: 0, y: 0 },
      bootstrap: "authoritative-stream",
    });
  return { interpreter, parsed, seed };
}

const numbered = Array.from({ length: LINES }, (_, index) => `line ${index}`);
const flood = encoder.encode(`${numbered.join("\r\n")}\r\n`);
const texts = (interpreter: TerminalReplicaInterpreter) => {
  const { history, grid } = interpreter.currentSnapshot();
  return [...history, ...grid]
    .map((row) =>
      row.cells
        .map((cell) => cell.grapheme || " ")
        .join("")
        .trimEnd(),
    )
    .filter(Boolean);
};

it("parses a flood of short lines in small turns and loses none of them", async () => {
  const { interpreter, parsed, seed } = open();
  await seed();
  parsed.length = 0;
  await interpreter.enqueue({ type: "write", data: flood });
  await interpreter.whenIdle();
  expect(Math.max(...parsed.map((turn) => turn.bytes))).toBeLessThanOrEqual(16 * 1024);
  expect(Math.max(...parsed.map((turn) => turn.lines))).toBeLessThanOrEqual(200);
  expect(texts(interpreter)).toEqual(numbered);
  await interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
});

it("does not build the cells of history rows nobody reads", async () => {
  const { interpreter, seed } = open();
  await seed();
  const freeze = vi.spyOn(Object, "freeze");
  await interpreter.enqueue({ type: "write", data: flood });
  await interpreter.whenIdle();
  const built = freeze.mock.calls.filter(
    ([value]) => Array.isArray(value) && value.length === COLS,
  ).length;
  freeze.mockRestore();
  expect(interpreter.currentSnapshot().history.length).toBeGreaterThan(LINES - 30);
  // One array of cells per history row before; now at most the screen's.
  expect(built).toBeLessThan(200);
  await interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
});

it("lets other work run while a large commit is read, and only then", async () => {
  // Every reading of the clock is 1 ms later: a turn is a few batches of rows.
  let now = 1_000;
  let yields = 0;
  const scheduler: SessionRuntimeScheduler = {
    nowMs: () => (now += 1),
    createId: () => "id",
    microtask: (task) => queueMicrotask(task),
    yieldTask: (task) => {
      yields += 1;
      const handle = setImmediate(task);
      return { cancel: () => clearImmediate(handle) };
    },
    timer: (task, delayMs) => {
      const handle = setTimeout(task, delayMs);
      return { cancel: () => clearTimeout(handle) };
    },
  };
  const { interpreter, parsed, seed } = open(scheduler);
  await seed();
  parsed.length = 0;
  yields = 0;
  await interpreter.enqueue({ type: "write", data: flood });
  await interpreter.whenIdle();
  // 6,000 rows in batches of 64, at most four batches a turn.
  expect(yields - (parsed.length - 1)).toBeGreaterThanOrEqual(20);
  // A keystroke's echo publishes in the turn that parsed it.
  yields = 0;
  await interpreter.enqueue({ type: "write", data: encoder.encode("x") });
  expect(yields).toBe(0);
  expect(texts(interpreter).at(-1)).toBe("x");
  await interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
});
