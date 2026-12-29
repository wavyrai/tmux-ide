// #1000 follow-up: a pane whose parser is behind skips to tmux's current state.
// What it then shows, holds and has done must equal parsing every byte.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { terminalReplicaRowsEqual } from "@tmux-ide/core";
import { respawnPaneHeld } from "../../lib/respawn-pane-held.ts";
import { MirrorService } from "../mirror/mirror-service.ts";
import { daemonRemoteClipboardHub } from "../remote-bridge/clipboard-hub.ts";
import type { HistoryAnchorIdentity } from "./history-anchor-owner.ts";
import { OutputBacklogBudget } from "./output-backlog.ts";
import { SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
afterEach(() => void vi.restoreAllMocks());

/**
 * Colours change rarely, so nearly every line after a
 * skip is drawn with state set before it. Clipboard writes and image uploads
 * are numbered. `write` ends its pieces at any byte, inside sequences too.
 */
const FLOOD = String.raw`
const { writeSync } = require("node:fs");
const [lines, label] = [Number(process.argv[2]), process.argv[3]];
const write = (data) => { for (let at = 0; at < data.length; ) { try { at += writeSync(1, data, at); } catch (e) { if (e.code !== "EAGAIN") throw e; } } };
process.stdin.once("data", () => {
  let out = "";
  for (let i = 1; i <= lines; i += 1) {
    if (i % 400 === 0) out += i % 800 ? "\x1b[0;3" + (i / 400 % 8) + "m" : "\x1b[1;4m";
    if (i % 5000 === 0) out += "\x1b]8;;http://x.test/" + i + "\x1b\\link\x1b]8;;\x1b\\";
    if (i % 1000 === 0) out += "\x1b]52;c;" + Buffer.from(label + i).toString("base64") + "\x07";
    if (i % 20000 === 0) out += "\x1b_Ga=t,q=2,f=24,s=1,v=1,i=" + i / 20000 + ";" + Buffer.from([i / 20000, 1, 2]).toString("base64") + "\x1b\\";
    if (i % 977 === 0) out += "\x1b(0qqx\x1b(B";
    if (i === lines >> 1) out += "\x1b[3g\x1b[5G\x1bH\x1b[17G\x1bH\r\x1b[5 q\x1b[?2004h\x1b[?1h\x1b=\x1b[?1002h\x1b[?1006h";
    out += "#" + String(i).padStart(9, "0") + " é漢 z\r\n";
    if (out.length > 60000) { write(Buffer.from(out)); out = ""; }
  }
  write(Buffer.from(out + "\ta\tb\r\n" + label + "-END"));
});
process.stdin.resume();
setInterval(() => {}, 1000);
`;

/** Cursor-addressed frames on the alternate screen, inside a scroll region. */
const FRAMES = String.raw`
const { writeSync } = require("node:fs");
const write = (data) => { for (let at = 0; at < data.length; ) { try { at += writeSync(1, data, at); } catch (e) { if (e.code !== "EAGAIN") throw e; } } };
process.stdin.setRawMode(true);
process.stdin.on("data", (key) => {
  if (String(key) === "q") return write(Buffer.from("\x1b[r\x1b[?1l\x1b[?1049l BACK-END"));
  let out = "\x1b[?1049h\x1b[H\x1b[2J\x1b[3;20r\x1b[?1h";
  for (let i = 1; i <= 900000; i += 1) {
    if (i % 300 === 0) out += "\x1b[0;4" + (i / 300 % 8) + "m";
    if (i % 2000 === 0) out += "\x1b]52;c;" + Buffer.from("tui" + i).toString("base64") + "\x07";
    out += "\x1b[" + (3 + i % 18) + ";" + (1 + i * 7 % 60) + "Hframe " + i + (i % 50 ? "" : "\x1b[20;1H\r\n") ;
    if (out.length > 60000) { write(Buffer.from(out)); out = ""; }
  }
  write(Buffer.from(out + "\x1b[4 q\x1b[22;5HTUI-END"));
});
setInterval(() => {}, 1000);
`;

function server() {
  const root = mkdtempSync("/tmp/tmi-catchup-");
  const socketPath = join(root, "tmux.sock");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socketPath, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
      maxBuffer: 256 * 1024 * 1024,
    }).trimEnd();
  const script = join(root, "flood.cjs");
  writeFileSync(script, FLOOD);
  const frames = join(root, "frames.cjs");
  writeFileSync(frames, FRAMES);
  const mirrors: MirrorService[] = [];
  const owners: SessionRuntimeTerminalReplicaOwner[] = [];
  return {
    tmux,
    /** The tmux we ship answers with its own grid; upstream has no -V here. */
    sendsHistoryInPieces: () =>
      spawnSync(
        "tmux",
        ["-S", socketPath, "capture-pane", "-p", "-V", "-R", "-S", "0", "-E", "0"],
        {
          env: { ...process.env, TMUX: "" },
          stdio: "ignore",
        },
      ).status === 0,
    program: (lines: number, label: string) => `${process.execPath} ${script} ${lines} ${label}`,
    mirror() {
      const mirror = new MirrorService({ socketPath, configFile: "/dev/null" });
      mirrors.push(mirror);
      return mirror;
    },
    frames: `${process.execPath} ${frames}`,
    /** An owner; `limit` bytes of queued output make it skip. */
    async owner(
      session: string,
      pane: number,
      budget?: OutputBacklogBudget,
      mirror: MirrorService = this.mirror(),
    ) {
      const cuts = { taken: 0, refused: 0, reseeds: [] as string[] };
      const pausedByTmux = { times: 0 };
      const subscribe = MirrorService.prototype.subscribe.bind(mirror);
      vi.spyOn(mirror, "subscribe").mockImplementation((request) =>
        subscribe({
          ...request,
          onEvent: (event) => {
            if (event.type === "cut") cuts[event.cut ? "taken" : "refused"] += 1;
            // Not sent for the pauses that the daemon itself asks for.
            if (
              event.type === "flow" &&
              event.state === "paused" &&
              event.reason === "backpressure"
            )
              pausedByTmux.times += 1;
            request.onEvent(event);
          },
        }).then((subscription) => ({
          ...subscription,
          reseed: (reason) => {
            cuts.reseeds.push(reason);
            subscription.reseed(reason);
          },
        })),
      );
      const described = await mirror.describeSession(session);
      const owner = new SessionRuntimeTerminalReplicaOwner(
        randomUUID(),
        session,
        described.panes[pane]!.semanticPaneId,
        mirror,
        {
          incarnation: "catchup:0",
          initialRevision: 0,
          ...(budget ? { backlogBudget: budget } : {}),
        },
      );
      owners.push(owner);
      let snapshot: TerminalReplicaSnapshot | null = null;
      await owner.subscribe((update) => {
        if (update.type === "terminal.seed") snapshot = update.snapshot;
      });
      return {
        owner,
        cuts,
        pausedByTmux,
        /** A session has one control client: close this one before the next. */
        async close() {
          await owner.dispose();
          await mirror.dispose();
        },
        /** The state now. Unlike a person's look, it does not fetch the history. */
        async state(): Promise<TerminalReplicaSnapshot> {
          const want = vi.spyOn(owner, "wantHistory").mockImplementation(() => undefined);
          const late = await owner.subscribe((update) => {
            if (update.type === "terminal.seed") snapshot = update.snapshot;
          });
          want.mockRestore();
          await late.close();
          return snapshot!;
        },
      };
    },
    async dispose() {
      for (const owner of owners) await owner.dispose();
      for (const mirror of mirrors) await mirror.dispose();
      spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const lineText = (row: TerminalReplicaSnapshot["grid"][number]) =>
  row.cells
    .map((cell) => cell.grapheme || (cell.width === 0 ? "" : " "))
    .join("")
    .trimEnd();
const screen = (state: TerminalReplicaSnapshot) => state.grid.map(lineText).join("\n");

/** One queued byte is too many, and a skip may follow the last one closely. */
const skipOften = () => new OutputBacklogBudget(0, undefined, 100);

type Rig = ReturnType<typeof server>;
type Pane = Awaited<ReturnType<Rig["owner"]>>;

async function shows(pane: Pane, text: string): Promise<void> {
  await vi.waitFor(async () => expect(screen(await pane.state())).toContain(text), {
    timeout: 60_000,
    interval: 200,
  });
}

/**
 * The state once it holds all of tmux's history. The tmux we ship sends the
 * newest rows with the screen and the older ones in pieces after it (#873).
 */
async function whole(
  rig: Rig,
  pane: Pane,
  target = "a",
  timeout = 30_000,
): Promise<TerminalReplicaSnapshot> {
  return await vi.waitFor(
    async () => {
      const state = await pane.state();
      expect(state.history).toHaveLength(
        Number(rig.tmux("display-message", "-p", "-t", target, "#{history_size}")),
      );
      return state;
    },
    { timeout, interval: 100 },
  );
}

/** The last line but one of the flood, at the tab stops the flood set. */
const TABBED = `${" ".repeat(4)}a${" ".repeat(11)}b`;

const cells = (row: TerminalReplicaSnapshot["grid"][number]) => ({
  wrapped: row.wrapped,
  cells: row.cells.map((cell) => JSON.stringify(cell)),
});

/** The pane's state equals what a new client reads from tmux. */
function expectSame(state: TerminalReplicaSnapshot, truth: TerminalReplicaSnapshot): void {
  // Cells, renditions and links too; a row's class depends on how it was read.
  for (const part of ["history", "grid"] as const) {
    expect(state[part]).toHaveLength(truth[part].length);
    // A capture prints a tab without its width, so the reference row is a guess.
    const other = state[part].findIndex(
      (row, at) => !terminalReplicaRowsEqual(row, truth[part][at]!) && lineText(row) !== TABBED,
    );
    if (other >= 0)
      expect([part, other, cells(state[part][other]!)]).toEqual([
        part,
        other,
        cells(truth[part][other]!),
      ]);
  }
  expect(state.modes).toEqual(truth.modes);
  expect([state.cursor.x, state.cursor.y, state.cursor.hidden]).toEqual([
    truth.cursor.x,
    truth.cursor.y,
    truth.cursor.hidden,
  ]);
}

function clipboardTexts() {
  const published = vi.spyOn(daemonRemoteClipboardHub, "publish");
  return (label: string) =>
    published.mock.calls.flatMap(([event]) =>
      event.type === "clipboard.write" && event.text.startsWith(label) ? [event.text] : [],
    );
}

describe.skipIf(!hasTmux)("a pane that skips to tmux's state", () => {
  it("shows, holds and has done what parsing every byte would", async () => {
    const LINES = 400_000;
    const rig = server();
    const clips = clipboardTexts();
    try {
      rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "10000");
      rig.tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "24", rig.program(LINES, "one"));
      const pane = await rig.owner("a", 0, skipOften());
      let images: readonly unknown[] = [];
      pane.owner.subscribeGraphics((state) => void (images = state.images));
      rig.tmux("send-keys", "-t", "a", "Enter");
      await shows(pane, "one-END");
      // Time for a history check to find a difference and recapture.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(pane.cuts.taken).toBeGreaterThan(0);
      // Nothing had to recapture the pane: the history check agrees with tmux.
      expect(pane.cuts.reseeds).toEqual([]);

      expect(clips("one")).toEqual(
        Array.from({ length: LINES / 1000 }, (_, index) => `one${(index + 1) * 1000}`),
      );
      expect(images).toHaveLength(LINES / 20_000);

      const state = await whole(rig, pane);
      await pane.close();
      const truth = await whole(rig, await rig.owner("a", 0));
      expectSame(state, truth);
      expect(state.cursor).toMatchObject({ style: "bar", blink: true });
      expect(state.grid.map(lineText)).toContain(TABBED);
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  it("places every pane's cut when several flood at once", async () => {
    const LINES = 150_000;
    const rig = server();
    const clips = clipboardTexts();
    try {
      rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "10000");
      rig.tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "60", rig.program(LINES, "p0"));
      for (const label of ["p1", "p2"]) {
        rig.tmux("split-window", "-t", "a", rig.program(LINES, label));
        rig.tmux("select-layout", "-t", "a", "even-vertical");
      }
      const budget = skipOften();
      const mirror = rig.mirror();
      const panes: Pane[] = [];
      for (const index of [0, 1, 2]) panes.push(await rig.owner("a", index, budget, mirror));
      for (const index of [0, 1, 2]) rig.tmux("send-keys", "-t", `a.${index}`, "Enter");
      for (const [index, pane] of panes.entries()) await shows(pane, `p${index}-END`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(panes.reduce((sum, pane) => sum + pane.cuts.taken, 0)).toBeGreaterThan(0);
      const states = await Promise.all(panes.map((pane, index) => whole(rig, pane, `a.${index}`)));
      for (const index of [0, 1, 2]) {
        expect(clips(`p${index}`)).toEqual(
          Array.from({ length: LINES / 1000 }, (_, n) => `p${index}${(n + 1) * 1000}`),
        );
        await panes[index]!.owner.dispose();
      }
      await panes[0]!.close();
      expect(budget.bytes).toBe(0);
      const fresh = rig.mirror();
      for (const index of [0, 1, 2])
        expectSame(
          states[index]!,
          await whole(rig, await rig.owner("a", index, undefined, fresh), `a.${index}`),
        );
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  it("keeps an alternate screen's region, rendition and modes, and the way back", async () => {
    const rig = server();
    const clips = clipboardTexts();
    try {
      rig.tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "24", rig.frames);
      const pane = await rig.owner("a", 0, skipOften());
      rig.tmux("send-keys", "-t", "a", "Enter");
      await shows(pane, "TUI-END");
      expect(pane.cuts.taken).toBeGreaterThan(0);
      expect(clips("tui")).toEqual(Array.from({ length: 450 }, (_, n) => `tui${(n + 1) * 2000}`));
      const inside = await pane.state();
      expect(inside.cursor).toMatchObject({ style: "underline", blink: false });
      rig.tmux("send-keys", "-t", "a", "q");
      await shows(pane, "BACK-END");
      const back = await pane.state();
      await pane.close();
      const mirror = rig.mirror();
      expectSame(back, await (await rig.owner("a", 0, undefined, mirror)).state());
      expect(inside.modes).toMatchObject({ alternateScreen: true, applicationCursor: true });
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  it("stays under the daemon's hard limit when several sessions flood at once", async () => {
    const LINES = 300_000;
    const rig = server();
    const clips = clipboardTexts();
    try {
      rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "2000");
      const names = ["s0", "s1", "s2", "s3"];
      for (const name of names)
        rig.tmux("new-session", "-d", "-s", name, "-x", "80", "-y", "24", rig.program(LINES, name));
      const budget = new OutputBacklogBudget(1024 * 1024, 32 * 1024 * 1024, 200);
      const panes: Pane[] = [];
      for (const name of names) panes.push(await rig.owner(name, 0, budget));
      let peak = 0;
      const watch = setInterval(() => void (peak = Math.max(peak, budget.bytes)), 5);
      for (const name of names) rig.tmux("send-keys", "-t", name, "Enter");
      for (const [index, pane] of panes.entries()) await shows(pane, `${names[index]}-END`);
      clearInterval(watch);
      // A pane that has just skipped waits, so the first limit can be passed;
      // the second, where a pane is paused and loses output, is not reached.
      expect(peak).toBeLessThan(budget.hardBytes);
      expect(peak).toBeGreaterThan(budget.limitBytes);
      expect(panes.flatMap((pane) => pane.cuts.reseeds)).not.toContain("parser-behind");
      for (const [index, name] of names.entries()) {
        const written = Array.from({ length: LINES / 1000 }, (_, n) => `${name}${(n + 1) * 1000}`);
        const copies = clips(name);
        // #1161: tmux drops a pane's waiting output, copies included, when it
        // pauses the pane for a slow daemon. What did arrive must still be right:
        // nothing else, nothing twice, and in order.
        const lossy = panes[index]!.pausedByTmux.times > 0;
        expect(copies).toEqual(lossy ? written.filter((text) => copies.includes(text)) : written);
      }
      await vi.waitFor(() => expect(budget.bytes).toBe(0));
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  // Respawns as a relaunch does: with a plain respawn-pane an upstream tmux 3.7
  // server can die while a control client reads the pane's flood (#1136).
  it.each([
    ["resizes", false],
    ["resizes and a respawn", true],
  ] as const)(
    "ends in tmux's state after %s in the middle of a flood",
    async (_name, respawn) => {
      const rig = server();
      try {
        rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "10000");
        rig.tmux(
          "new-session",
          "-d",
          "-s",
          "a",
          "-x",
          "80",
          "-y",
          "24",
          rig.program(respawn ? 900_000 : 400_000, "x"),
        );
        const budget = skipOften();
        const pane = await rig.owner("a", 0, budget);
        rig.tmux("send-keys", "-t", "a", "Enter");
        for (const [cols, rows] of [
          [90, 30],
          [60, 20],
          [100, 24],
        ] as const) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          rig.tmux("resize-window", "-t", "a", "-x", String(cols), "-y", String(rows));
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (respawn) {
          const id = rig.tmux("display-message", "-p", "-t", "a", "#{pane_id}").trim();
          await respawnPaneHeld((args) => rig.tmux(...args), id, [
            ...["respawn-pane", "-k", "-t", id],
            rig.program(100_000, "again"),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 700));
          rig.tmux("send-keys", "-t", "a", "Enter");
        }
        await shows(pane, respawn ? "again-END" : "x-END");
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(pane.cuts.taken).toBeGreaterThan(0);
        const state = await whole(rig, pane);
        await pane.close();
        expect(budget.bytes).toBe(0);
        expectSame(state, await whole(rig, await rig.owner("a", 0)));
      } finally {
        await rig.dispose();
      }
    },
    120_000,
  );

  it("keeps the line a reader is at when tmux's whole history arrives", async () => {
    const rig = server();
    try {
      rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "10000");
      rig.tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "24", rig.program(200_000, "x"));
      const pane = await rig.owner("a", 0, skipOften());
      // The history comes once the pane is quiet, so every skip leaves few lines.
      Object.assign(pane.owner, { wantHistory: () => undefined });
      let place: { token: string; line: string } | null = null;
      let proof!: HistoryAnchorIdentity;
      await pane.owner.subscribe((update) => {
        proof = update;
        if (update.type !== "terminal.seed") return;
        // Scrolls up a hundred lines whenever a skip has left few of them.
        const { history } = update.snapshot;
        if (history.length < 200 || history.length > 1_000) return;
        const index = history.length - 100;
        const anchor = pane.owner.captureHistoryAnchor(update, index);
        if (anchor.status !== "captured") throw new Error(anchor.status);
        place = { token: anchor.token, line: lineText(history[index]!) };
      });
      rig.tmux("send-keys", "-t", "a", "Enter");
      await shows(pane, "x-END");
      const { history } = await vi.waitFor(
        async () => {
          const state = await pane.state();
          const size = rig.tmux("display-message", "-p", "-t", "a", "#{history_size}");
          expect(state.history).toHaveLength(Number(size));
          return state;
        },
        { timeout: 30_000 },
      );
      if (!place) throw new Error("no skip");
      const { token, line } = place as { token: string; line: string };
      const now = pane.owner.resolveHistoryAnchor(proof, token);
      // Every line is another one. Only one that tmux has dropped may be lost.
      const index = history.findIndex((row) => lineText(row) === line);
      expect(now).toMatchObject(
        index < 0 ? { status: "lost" } : { status: "resolved", historyIndex: index },
      );
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  it("ends with the pane when it closes in the middle of a flood", async () => {
    const rig = server();
    try {
      rig.tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "24", "sleep 600");
      rig.tmux("split-window", "-t", "a", rig.program(5_000_000, "x"));
      const budget = skipOften();
      const pane = await rig.owner("a", 1, budget);
      rig.tmux("send-keys", "-t", "a.1", "Enter");
      await vi.waitFor(() => expect(pane.cuts.taken).toBeGreaterThan(0), { timeout: 30_000 });
      rig.tmux("kill-pane", "-t", "a.1");
      await vi.waitFor(() => expect(budget.bytes).toBe(0), { timeout: 30_000 });
      await vi.waitFor(() =>
        expect(pane.owner.subscribe(() => undefined)).rejects.toThrow("disposed"),
      );
    } finally {
      await rig.dispose();
    }
  }, 120_000);

  it("reads as much of the history as one capture can hold, and then stops asking", async () => {
    const rig = server();
    try {
      rig.tmux("start-server", ";", "set-option", "-g", "history-limit", "10000");
      // 10,000 rows of 2,000 columns: 20 MB, and a capture may have 16. Only the
      // tmux we ship can send the rest, in pieces after it.
      const flood = "read x; yes $(printf %02000d 7) | head -n 12000; printf WIDE-END; exec cat";
      rig.tmux("new-session", "-d", "-s", "a", "-x", "2000", "-y", "20", "sh", "-c", flood);
      const pane = await rig.owner("a", 0, skipOften());
      rig.tmux("send-keys", "-t", "a", "Enter");
      await shows(pane, "WIDE-END");
      expect(pane.cuts.taken).toBeGreaterThan(0);
      if (rig.sendsHistoryInPieces()) await whole(rig, pane, "a", 90_000);
      else
        await vi.waitFor(async () => expect((await pane.state()).history).toHaveLength(5_000), {
          timeout: 15_000,
          interval: 250,
        });
      const { taken, refused } = pane.cuts;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(pane.cuts).toMatchObject({ taken, refused, reseeds: [] });
    } finally {
      await rig.dispose();
    }
  }, 120_000);
});
