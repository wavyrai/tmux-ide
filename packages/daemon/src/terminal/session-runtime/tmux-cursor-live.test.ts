// #1159: a pane's live view keeps the cursor and the text where its tmux has them.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { MirrorService } from "../mirror/mirror-service.ts";
import { SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";
import { TMUX_CURSOR_CASES } from "./tmux-cursor-cases.ts";

/** Prints one text per byte it reads. The terminal must not change what it prints. */
const PROGRAM = String.raw`
const { readFileSync, writeSync } = require("node:fs");
const texts = JSON.parse(readFileSync(process.argv[2], "utf8"));
let next = 0;
process.stdin.on("data", (keys) => { for (const _ of keys) writeSync(1, texts[next++] ?? ""); });
`;
const CLEAR = "\x1b[?1049l\x1bc\x1b[3J\x1b[H\x1b7\x1b[?1049h\x1b[?1049l";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function pane(texts: string[]) {
  const root = mkdtempSync("/tmp/tmi-cursor-");
  const socketPath = join(root, "s");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-u", "-S", socketPath, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    });
  const [program, input] = ["p.cjs", "in.json"].map((file) => join(root, file));
  writeFileSync(program!, PROGRAM);
  writeFileSync(input!, JSON.stringify(texts));
  cleanups.push(() => {
    spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });
  tmux(
    ...["new-session", "-d", "-s", "w", "-x", "10", "-y", "4"],
    `stty raw -echo; exec ${process.execPath} ${program} ${input}`,
  );
  const mirror = new MirrorService({ socketPath, configFile: "/dev/null" });
  cleanups.push(() => mirror.dispose());
  const described = await mirror.describeSession("w");
  const owner = new SessionRuntimeTerminalReplicaOwner(
    randomUUID(),
    "w",
    described.panes[0]!.semanticPaneId,
    mirror,
    { incarnation: "cursor:0", initialRevision: 0 },
  );
  cleanups.push(() => owner.dispose());
  let live: TerminalReplicaSnapshot | null = null;
  const ours = async () => {
    const late = await owner.subscribe((update) => {
      if (update.type === "terminal.seed") live = update.snapshot;
    });
    await late.close();
    const rows = live!.grid.map((row) =>
      row.cells
        .map((cell) => (cell.width === 0 ? "" : cell.grapheme || " "))
        .join("")
        .trimEnd(),
    );
    return { rows, x: live!.cursor.x, y: live!.cursor.y };
  };
  const theirs = () => {
    const rows = tmux("capture-pane", "-p", "-t", "w").split("\n").slice(0, -1);
    const [x, y, cols] = tmux(
      "display-message",
      "-p",
      "-t",
      "w",
      "#{cursor_x} #{cursor_y} #{pane_width}",
    )
      .split(" ")
      .map(Number);
    return { rows: rows.map((row) => row.trimEnd()), x: Math.min(x!, cols! - 1), y: y! };
  };
  await ours();
  let shown = theirs();
  /** Let the program print its next text and wait for tmux to have it. */
  const step = async (marks: (state: ReturnType<typeof theirs>) => boolean) => {
    tmux("send-keys", "-t", "w", "g");
    await vi.waitFor(() => expect(marks((shown = theirs()))).toBe(true), 10_000);
    return shown;
  };
  return { tmux, ours, theirs, step };
}

describe.skipIf(!hasTmux)("the cursor past the last column", () => {
  it("is where tmux has it after every kind of sequence", async () => {
    // A mark in the title says that tmux has read a text to its end.
    const texts = TMUX_CURSOR_CASES.map(([, text], i) => `${CLEAR}${text}\x1b]2;done${i}\x07`);
    const { tmux, ours, theirs, step } = await pane(texts);
    const wrong: unknown[] = [];
    for (const [i, [name, , expected]] of TMUX_CURSOR_CASES.entries()) {
      const title = () => tmux("display-message", "-p", "-t", "w", "#{pane_title}").trim();
      await step(() => title() === `done${i}`);
      const tmuxHas = theirs();
      expect(`@${tmuxHas.x + 1},${tmuxHas.y + 1}`, name).toBe(
        expected.slice(expected.lastIndexOf("@")).replace("@11,", "@10,"),
      );
      await vi
        .waitFor(async () => expect(await ours()).toEqual(tmuxHas), 2_000)
        .catch(async () => wrong.push([name, { tmux: tmuxHas, ours: await ours() }]));
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it.each([
    ["wider", 14],
    ["narrower", 7],
    ["so narrow that the text ends at the edge again", 5],
  ])(
    "stays there when the pane gets %s",
    async (_name, cols) => {
      const has = (text: string) => (state: { rows: string[] }) =>
        state.rows.join("").includes(text);
      const { tmux, ours, theirs, step } = await pane(["x\r\nabcdefghij", "\bQ", "RST\b\b\x1b[DU"]);
      const same = async () =>
        await vi.waitFor(async () => expect(await ours()).toEqual(theirs()), 10_000);
      await step(has("j"));
      await same();
      tmux("resize-window", "-t", "w", "-x", String(cols), "-y", "4");
      await vi.waitFor(async () => expect((await ours()).rows.join("")).toContain("j"), 5_000);
      // Long enough for the capture that follows a resize.
      await new Promise((resolve) => setTimeout(resolve, 700));
      await same();
      await step(has("Q"));
      await same();
      await step(has("U"));
      await same();
    },
    60_000,
  );
});
