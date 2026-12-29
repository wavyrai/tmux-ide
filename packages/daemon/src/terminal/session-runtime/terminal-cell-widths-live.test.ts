// #1157: a pane's live view gives every character the cells tmux gives it.
// tmux itself is the judge: the program asks it for the cursor after each sample.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { MirrorService } from "../mirror/mirror-service.ts";
import { SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";

const COLS = 40;
const SAMPLES: Record<string, string> = {
  warning: "⚠️",
  "check mark": "✔️",
  heart: "❤️",
  keycap: "1️⃣",
  "text style": "⚡︎",
  "plain symbol": "⚠",
  "joined pair": "👩‍💻",
  family: "👨‍👩‍👧‍👦",
  "rainbow flag": "🏳️‍🌈",
  "skin tone": "👍🏽",
  "joined with skin tone": "🧑🏽‍🚀",
  flag: "🇳🇱",
  "two flags": "🇳🇱🇯🇵",
  "three letters": "🇳🇱🇯",
  "newer emoji": "🫩🪿🫨",
  wide: "你好ｶﾞ",
  accents: "e\u0301o\u0308\u0323",
  hindi: "नमस्ते",
  thai: "สวัสดี",
  "hangul letters": "\u1112\u1161\u11ab",
  "lone hangul vowel": "a\u1161b",
  "hangul filler": "a\u3164b",
  "colour before the selector": "⚠\u001b[31m\ufe0f\u001b[m",
  "colour inside a joined pair": "👩\u001b[31m\u200d\u001b[32m💻\u001b[m",
  "cursor moved before the selector": "⚠\u001b[1C\u001b[1D\ufe0f",
  "selector on a space": " \ufe0f",
  "selector at the start": "\ufe0f",
  "selector on a letter": "a\ufe0f",
  "tone alone": "🏽",
  "letter after a joiner": "👩\u200da",
  "box, accent and chinese after a joiner": "a\u200d─|b\u200dé|c\u200d漢|漢\u200d字",
  "a joiner at the edge without autowrap": `\u001b[?7l\u001b[${COLS - 1}Ga\u200d─é漢\u001b[?7h`,
  "inserted boxes and chinese": "abc\r\u001b[4h─漢\u001b[4l",
  "half of a wide character at the edge": `\u001b[?7l\u001b[${COLS - 1}G漢漢a\u001b[?7h`,
  "a mark on an empty cell": "\u001b[3G\u0301",
  "more marks than a cell holds": `a${"\u0301".repeat(20)}b`,
  "box, accents and chinese": "┌─┐éü漢─字é█⠋",
  "too many joined": "👩‍👩‍👩‍👩‍👩‍👩",
  "too long with tones": "👩🏽‍👩🏽‍👩🏽‍👩🏽",
  "selector in the last column": `\u001b[${COLS}G⚠️`,
  "chinese with one cell left": `${"a".repeat(COLS - 1)}漢`,
  "wide in the last column": `\u001b[${COLS}G👩‍💻`,
  "selector one before the last": `\u001b[${COLS - 1}G⚠️`,
};

/** Prints each sample on its own row, and what tmux says the cursor column is. */
const PROGRAM = String.raw`
const { readFileSync, writeFileSync, writeSync } = require("node:fs");
const [, , input, output] = process.argv;
const samples = JSON.parse(readFileSync(input, "utf8"));
process.stdin.setRawMode(true);
let reply = "", waiting = null;
process.stdin.on("data", (data) => {
  reply += data;
  const found = /\x1b\[(\d+);(\d+)R/.exec(reply);
  if (found && waiting) { reply = ""; const done = waiting; waiting = null; done([Number(found[1]), Number(found[2])]); }
  else if (reply.includes("g") && !waiting) { reply = ""; run(); }
});
const cursor = () => new Promise((resolve) => { waiting = resolve; writeSync(1, "\x1b[6n"); });
async function run() {
  const columns = {};
  for (const [name, text] of Object.entries(samples)) {
    // Split inside characters: a write may end anywhere.
    const bytes = Buffer.from(text);
    writeSync(1, bytes.subarray(0, 2)); writeSync(1, bytes.subarray(2));
    columns[name] = await cursor();
    writeSync(1, "|" + "\r\n");
  }
  writeFileSync(output, JSON.stringify(columns));
}
setInterval(() => {}, 1000);
`;

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Row = TerminalReplicaSnapshot["grid"][number];
const cells = (row: Row) =>
  row.cells.map((cell) => (cell.width === 0 ? "" : `${cell.grapheme || " "}/${cell.width}`));
const allRows = (state: TerminalReplicaSnapshot) => [...state.history, ...state.grid];
/**
 * Content rows only. A wide character that wraps can leave a blank row, and
 * capture-pane -J drops such a row: a tmux without our grid reader loses it.
 * A joiner with nothing before it is invisible, and capture-pane cannot return it.
 */
const written = (state: TerminalReplicaSnapshot) => {
  const rows = allRows(state).map((row) => {
    const kept = cells(row);
    while (kept.at(-1) === " /1") kept.pop();
    return kept.join(" ").replace(/^\u200d/u, "");
  });
  return rows.filter((row) => row !== "");
};

async function pane(options: string[][] = [], rows = 60) {
  const root = mkdtempSync("/tmp/tmi-widths-");
  const socketPath = join(root, "s");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-u", "-S", socketPath, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trimEnd();
  const [program, input, output] = ["p.cjs", "in.json", "out.json"].map((f) => join(root, f));
  writeFileSync(program!, PROGRAM);
  writeFileSync(input!, JSON.stringify(SAMPLES));
  cleanups.push(() => {
    spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });
  tmux(
    ...["new-session", "-d", "-s", "w", "-x", String(COLS), "-y", String(rows)],
    `${process.execPath} ${program} ${input} ${output}`,
  );
  for (const option of options) tmux("set-option", "-s", ...option);
  const open = async () => {
    const mirror = new MirrorService({ socketPath, configFile: "/dev/null" });
    const described = await mirror.describeSession("w");
    const owner = new SessionRuntimeTerminalReplicaOwner(
      randomUUID(),
      "w",
      described.panes[0]!.semanticPaneId,
      mirror,
      { incarnation: "widths:0", initialRevision: 0 },
    );
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await owner.dispose();
      await mirror.dispose();
    };
    cleanups.push(close);
    const state = async (): Promise<TerminalReplicaSnapshot> => {
      let snapshot: TerminalReplicaSnapshot | null = null;
      const late = await owner.subscribe((update) => {
        if (update.type === "terminal.seed") snapshot = update.snapshot;
      });
      await late.close();
      return snapshot!;
    };
    await state();
    return { state, close };
  };
  const live = await open();
  tmux("send-keys", "-t", "w", "g");
  await vi.waitFor(() => expect(existsSync(output!)).toBe(true), { timeout: 20_000 });
  const columns = JSON.parse(readFileSync(output!, "utf8")) as Record<string, [number, number]>;
  return { tmux, open, live, columns };
}

describe.skipIf(!hasTmux)("character cells", () => {
  it.each([
    ["by default", []],
    ["with the selector option off", [["variation-selector-always-wide", "off"]]],
    [
      "with widths of the user's own",
      [
        ["codepoint-widths[0]", "U+2714=2"],
        ["codepoint-widths[1]", "U+1FABF=1"],
      ],
    ],
  ] as [string, string[][]][])(
    "follows tmux %s",
    async (_name, options) => {
      const { live, columns, open } = await pane(options);
      await vi.waitFor(
        async () => {
          const rows = allRows(await live.state());
          const seen = Object.fromEntries(
            Object.entries(columns).map(([name, [row, column]]) => {
              // The bar goes where tmux says the cursor is; one past the end wraps.
              const at = rows[row - 1]!.cells[column - 1];
              return [
                name,
                at?.grapheme === "|"
                  ? "bar"
                  : cells(rows[row - 1]!)
                      .join(" ")
                      .trimEnd(),
              ];
            }),
          );
          const wrong = Object.entries(seen).filter(
            ([name, value]) => value !== "bar" && !name.includes("last"),
          );
          expect(wrong).toEqual([]);
        },
        { timeout: 10_000, interval: 200 },
      );
      const before = written(await live.state());
      await live.close();
      const attached = await open();
      await vi.waitFor(async () => expect(before).toEqual(written(await attached.state())), 5_000);
    },
    60_000,
  );

  it("keeps the same cells in history and after a resize", async () => {
    const { live, tmux, open } = await pane([], 10);
    await vi.waitFor(async () => expect((await live.state()).history.length).toBeGreaterThan(20));
    for (const cols of [COLS, 23, 57]) {
      tmux("resize-window", "-t", "w", "-x", String(cols), "-y", "10");
      await vi.waitFor(async () => expect((await live.state()).grid[0]!.cells).toHaveLength(cols));
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    const before = written(await live.state());
    await live.close();
    const attached = await open();
    await vi.waitFor(async () => expect(before).toEqual(written(await attached.state())), 5_000);
  }, 60_000);
});
