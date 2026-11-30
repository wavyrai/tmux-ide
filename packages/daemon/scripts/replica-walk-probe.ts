// Time to fill a pane past its history limit, and of a full history walk: leaving the alternate screen with a full
// history makes the replica re-read every history row. Run with:
//   node packages/daemon/scripts/replica-walk-probe.ts <history-limit> <cols>
import { TerminalReplicaInterpreter } from "../src/terminal/session-runtime/terminal-replica-interpreter.ts";

const limit = Number(process.argv[2] ?? 10000);
const cols = Number(process.argv[3] ?? 80);
const rows = 24;
const encoder = new TextEncoder();
const interpreter = new TerminalReplicaInterpreter({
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
const total = Math.ceil(limit * 1.05) + rows;
const fillStart = performance.now();
for (let n = 0; n < total; n += 200) {
  let chunk = "";
  for (let k = n; k < Math.min(total, n + 200); k++)
    chunk += `\x1b[38;5;${k % 256}m${`row ${k} `.padEnd(cols, "x").slice(0, cols)}\x1b[0m\r\n`;
  await interpreter.enqueue({ type: "write", data: encoder.encode(chunk) });
}
await interpreter.whenIdle();
const fillMs = Math.round(performance.now() - fillStart);
const times: number[] = [];
for (let round = 0; round < 7; round++) {
  await interpreter.enqueue({ type: "write", data: encoder.encode("\x1b[?1049hfull screen app") });
  await interpreter.whenIdle();
  const start = performance.now();
  await interpreter.enqueue({ type: "write", data: encoder.encode("\x1b[?1049l") });
  await interpreter.whenIdle();
  times.push(performance.now() - start);
}
const before = interpreter.stats();
console.log(
  JSON.stringify({
    limit,
    cols,
    historyRows: interpreter.currentSnapshot().history.length,
    leaveAltMs: times.map((t) => Math.round(t * 10) / 10),
    historyRowsRead: before.historyRowsRead,
    fillMs,
  }),
);
interpreter.enqueue({ type: "close", reason: "runtime-disposed" });
