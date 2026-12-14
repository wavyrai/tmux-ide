/**
 * Pane programs for the many-pane benchmark (card #974).
 *
 *   node workloads.mjs chatty --gate <file> --rate <lines/s> --cols <n> --label <text>
 *
 * A chatty pane prints `rate` lines per second, each exactly `cols` printable
 * columns, while the gate file exists, and prints nothing while it does not.
 * It checks the gate every 100 ms. Output is paced by the clock, not by a
 * timer per line: every 10 ms it writes the lines that are due, so timer drift
 * does not lower the rate. Idle and target panes need no program of their own;
 * the harness gives them `sh -i` and `cat` (see paneCommand).
 */
/* global process, performance, setInterval */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CHATTY_DEFAULTS = Object.freeze({ rate: 100, cols: 80 });
const TICK_MS = 10;
const GATE_POLL_MS = 100;

/** @param {string} value */
function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The shell command tmux runs in a pane of the given role.
 * @param {"target" | "idle" | "chatty"} role
 * @param {{ gate: string, rate: number, cols: number, label: string }} [chatty]
 */
export function paneCommand(role, chatty) {
  if (role === "target") return "exec cat";
  if (role === "idle") return "exec sh -i";
  if (!chatty) throw new Error("a chatty pane needs its gate and rate");
  return `exec ${[
    process.execPath,
    fileURLToPath(import.meta.url),
    "chatty",
    "--gate",
    chatty.gate,
    "--rate",
    String(chatty.rate),
    "--cols",
    String(chatty.cols),
    "--label",
    chatty.label,
  ]
    .map(shellQuote)
    .join(" ")}`;
}

/**
 * One output line of exactly `cols` columns: label, sequence, then filler that
 * changes with the sequence so every line differs from the last.
 * @param {string} label
 * @param {number} sequence
 * @param {number} cols
 */
export function chattyLine(label, sequence, cols) {
  const head = `${label} ${String(sequence).padStart(8, "0")} `;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let line = head;
  for (let index = 0; line.length < cols; index += 1)
    line += alphabet[(sequence + index) % alphabet.length];
  return line.slice(0, cols);
}

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const options = { gate: "", rate: CHATTY_DEFAULTS.rate, cols: CHATTY_DEFAULTS.cols, label: "c" };
  for (let index = 0; index < argv.length; index += 2) {
    const [key, value] = [argv[index], argv[index + 1]];
    if (value === undefined) throw new Error(`missing value for ${key}`);
    if (key === "--gate") options.gate = value;
    else if (key === "--rate") options.rate = Number(value);
    else if (key === "--cols") options.cols = Number(value);
    else if (key === "--label") options.label = value;
    else throw new Error(`unknown option ${key}`);
  }
  if (!options.gate) throw new Error("--gate is required");
  if (!(options.rate > 0) || !(options.cols >= 20)) throw new Error("bad --rate or --cols");
  return options;
}

/** @param {readonly string[]} argv */
function runChatty(argv) {
  const options = parseArgs(argv);
  let open = existsSync(options.gate);
  let sequence = 0;
  let startedAt = performance.now();
  let written = 0;
  setInterval(() => {
    const now = existsSync(options.gate);
    if (now && !open) {
      startedAt = performance.now();
      written = 0;
    }
    open = now;
  }, GATE_POLL_MS);
  setInterval(() => {
    if (!open) return;
    const due = Math.floor(((performance.now() - startedAt) / 1000) * options.rate) - written;
    if (due <= 0) return;
    let chunk = "";
    for (let index = 0; index < due; index += 1)
      chunk += `${chattyLine(options.label, sequence++, options.cols)}\n`;
    written += due;
    process.stdout.write(chunk);
  }, TICK_MS);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "chatty") runChatty(rest);
  else {
    process.stderr.write("usage: workloads.mjs chatty --gate <file> [--rate n] [--cols n]\n");
    process.exit(2);
  }
}
