import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { SessionRuntimeTerminalReplicaOwner } from "../session-runtime/terminal-replica-owner.ts";
import { MirrorControlChannel } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";

const available = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Prints for 1.5 s in the alternate screen, so its history size never changes. */
const PROGRAM = `process.stdout.write("\\x1b[?1049h"); process.stdin.once("data", () => {
  let n = 0; const end = Date.now() + 1500;
  const print = () => { const done = Date.now() > end; let text = "";
    for (let i = 0; i < 400; i++) text += "line " + n++ + "\\r\\n";
    process.stdout.write(text + (done ? "THE-END" : "")); if (!done) setTimeout(print, 5); };
  print(); }); process.stdin.resume(); setInterval(() => {}, 1e6);`;

/**
 * Upstream tmux 3.7c and 3.8a can keep the pause of a slow client in their
 * queue and stop writing (#1158). The daemon reads slowly here at the moments
 * that leave none of its commands to come after the pause.
 */
describe.skipIf(!available)("a pane that tmux paused without a word", () => {
  let root: string;
  let socketPath: string;
  let mirror: MirrorService;
  let io: MirrorControlChannel;
  let viewer: ChildProcess;
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socketPath, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trim();

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmi-lost-pause-");
    socketPath = join(root, "s");
    writeFileSync(join(root, "print.cjs"), PROGRAM);
    const command = `${process.execPath} ${join(root, "print.cjs")}`;
    tmux("new-session", "-d", "-s", "a", "-x", "80", "-y", "24", command);
    tmux("set-option", "-g", "automatic-rename", "off");
    mirror = new MirrorService({
      createIo: (session, handlers) =>
        (io = new MirrorControlChannel({ session, handlers, socketPath, configFile: "/dev/null" })),
    });
    // Another client that takes no output keeps tmux reading the program.
    const attach = ["-S", socketPath, "-C", "attach", "-t", "a", "-f", "no-output,ignore-size"];
    viewer = spawn("tmux", attach, {
      env: { ...process.env, TMUX: "" },
      stdio: ["pipe", "ignore", "ignore"],
    });
  });
  afterEach(async () => {
    await mirror.dispose();
    viewer.kill();
    spawnSync("tmux", ["-S", socketPath, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });

  /** Lets the daemon read one line now and then for 2.6 s, then everything. */
  async function readSlowly(asksForHistory: boolean): Promise<void> {
    const proc = (io as unknown as { proc: ChildProcess }).proc;
    const out = proc.stdout!;
    const read = out.listeners("data") as ((text: string) => void)[];
    const commands: string[] = [];
    let held = "";
    let since = 0;
    let slow = true;
    out.removeAllListeners("data");
    out.on("data", (text: string) => {
      if (!slow) return read.forEach((listener) => listener(text));
      held += text;
      if (held.split("\n").length <= 5) return;
      out.pause();
      since ||= Date.now();
    });
    out.resume();
    const write = vi.spyOn(proc.stdin!, "write").mockImplementation(((text: string) => {
      if (since) commands.push(text);
      return original(text);
    }) as never);
    const original = Object.getPrototypeOf(proc.stdin!).write.bind(proc.stdin) as (
      text: string,
    ) => boolean;
    const line = () => {
      // Until the history question is out, hand over all but the last lines.
      const asked = !asksForHistory || commands.some((text) => text.includes("#{history_size}"));
      const length =
        (asked ? held.indexOf("\n") : held.split("\n").slice(0, -3).join("\n").length) + 1;
      const text = held.slice(0, length);
      held = held.slice(length);
      read.forEach((listener) => listener(text));
    };
    while (!since) await delay(1);
    line();
    for (const at of [1_000, 2_000]) {
      await delay(since + at - Date.now());
      line();
    }
    await delay(since + 2_600 - Date.now());
    slow = false;
    read.forEach((listener) => listener(held));
    write.mockRestore();
    out.resume();
  }

  it("goes on by itself in the app", async () => {
    const pane = (await mirror.describeSession("a")).panes[0]!;
    const owner = new SessionRuntimeTerminalReplicaOwner(
      randomUUID(),
      "a",
      pane.semanticPaneId,
      mirror,
      { incarnation: "a:0", initialRevision: 0 },
    );
    let snapshot: TerminalReplicaSnapshot | null = null;
    const watch = () =>
      owner.subscribe((update) => {
        if (update.type === "terminal.seed") snapshot = update.snapshot;
      });
    await watch();
    await delay(1_500);
    tmux("send-keys", "-t", "a", "Enter");
    await delay(300);
    await readSlowly(true);
    await vi.waitFor(
      async () => {
        await (await watch()).close();
        const rows = snapshot!.grid.map((row) => row.cells.map((cell) => cell.grapheme).join(""));
        expect(rows.join("\n")).toContain("THE-END");
      },
      { timeout: 6_000, interval: 200 },
    );
    await owner.dispose();
  }, 30_000);

  it("goes on by itself for a reader that never asks for the history size", async () => {
    const pane = (await mirror.describeSession("a")).panes[0]!;
    let text = "";
    const subscription = await mirror.subscribe({
      session: "a",
      semanticPaneId: pane.semanticPaneId,
      onEvent: (event) => {
        const data = (event as { data?: Uint8Array }).data;
        if (data) text = (text + Buffer.from(data).toString("latin1")).slice(-20_000);
      },
    });
    await delay(1_500);
    tmux("send-keys", "-t", "a", "Enter");
    await delay(300);
    await readSlowly(false);
    await vi.waitFor(() => expect(text).toContain("THE-END"), { timeout: 6_000 });
    await subscription.close();
  }, 30_000);
});
