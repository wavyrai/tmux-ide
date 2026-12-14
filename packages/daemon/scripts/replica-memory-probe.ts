// Heap held by one pane's terminal replica (the xterm parser plus the projected
// rows), sans-I/O. Run with:
//   node --expose-gc packages/daemon/scripts/replica-memory-probe.ts <history-limit> <cols> [plain|dense|percell]
// Prints one JSON line. Run each case in a fresh process.
import { TerminalReplicaInterpreter } from "../src/terminal/session-runtime/terminal-replica-interpreter.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with node --expose-gc");

const limit = Number(process.argv[2] ?? 2000);
const cols = Number(process.argv[3] ?? 80);
const shape = (process.argv[4] ?? "dense") as "plain" | "dense" | "percell";
const rows = 24;

const words = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor".split(
  " ",
);

// One line exactly `cols` cells wide, so nothing wraps.
function line(n: number): string {
  let out = "";
  let width = 0;
  let w = n;
  while (width < cols) {
    if (shape === "percell") {
      out += `\x1b[38;5;${(n + width) % 256}m${String.fromCharCode(33 + ((n + width) % 94))}`;
      width += 1;
      continue;
    }
    const word = `${words[w % words.length]!} `.slice(0, cols - width);
    w += 1;
    out += shape === "dense" ? `\x1b[38;5;${(n * 7 + w) % 256};1m${word}\x1b[0m` : word;
    width += word.length;
  }
  return `${out}\x1b[0m\r\n`;
}

async function settle(): Promise<number> {
  for (let i = 0; i < 6; i++) {
    gc!();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}

const encoder = new TextEncoder();
const before = await settle();
let interpreter: TerminalReplicaInterpreter | null = new TerminalReplicaInterpreter({
  generation: 1 as never,
  workspaceName: "probe",
  semanticPaneId: "pane",
  incarnation: "1:0",
  cols,
  rows,
  scrollback: limit,
});
await interpreter.enqueue({
  type: "reseed",
  cols,
  rows,
  chunks: [],
  cursor: { x: 0, y: 0 },
  bootstrap: "painted-capture",
});
// Fill past the limit so tmux-style collection has run, as in a long-lived pane.
const total = Math.ceil(limit * 1.05) + rows;
for (let n = 0; n < total; n += 200) {
  let chunk = "";
  for (let k = n; k < Math.min(total, n + 200); k++) chunk += line(k);
  await interpreter.enqueue({ type: "write", data: encoder.encode(chunk) });
}
await interpreter.whenIdle();
const historyRows = interpreter.currentSnapshot().history.length;
const firstCell = interpreter.currentSnapshot().history[0]?.cells[0]?.grapheme;
const held = await settle();
interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
await interpreter.whenIdle().catch(() => undefined);
interpreter = null;
const after = await settle();
const mib = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10;
console.log(
  JSON.stringify({
    limit,
    cols,
    shape,
    historyRows,
    firstCell,
    heldMiB: mib(held - after),
    heldOverBaselineMiB: mib(held - before),
    bytesPerCell: Math.round((held - after) / ((historyRows + rows) * cols)),
  }),
);
