import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import { sendSignal } from "../../../../test-support/process-signal.ts";

describe("root renderer error containment", () => {
  it.each(["uncaughtException", "unhandledRejection"])(
    "frames %s diagnostics without writing a raw Bun error over the terminal",
    (event) => {
      // Use a separate real Bun renderer: emitting a process error in the test
      // runner would exercise its handlers instead of the application's owner.
      const entry = new URL("./application-root-renderer.ts", import.meta.url).href;
      const source = `
        const originalConsole = globalThis.console;
        const listenersBefore = process.listenerCount(${JSON.stringify(event)});
        const { createApplicationRootRenderer } = await import(${JSON.stringify(entry)});
        const renderer = await createApplicationRootRenderer(false);
        const initiallyVisible = renderer.console.visible;
        const captured = globalThis.console !== originalConsole;
        process.emit(${JSON.stringify(event)}, new Error("OWNED_DIAGNOSTIC"));
        await new Promise(resolve => setTimeout(resolve, 60));
        const visibleAfterError = renderer.console.visible;
        renderer.console.hide();
        console.log("OWNED_RETAINED_DIAGNOSTIC");
        const retainedBeforeDestroy = renderer.console.getCachedLogs().includes("OWNED_RETAINED_DIAGNOSTIC");
        renderer.destroy();
        await new Promise(resolve => setTimeout(resolve, 20));
        process.stdout.write("\\nRENDERER_RECEIPT " + JSON.stringify({
          initiallyVisible, captured, visibleAfterError, retainedBeforeDestroy,
          cacheCleared: renderer.console.getCachedLogs() === "",
          restored: globalThis.console === originalConsole,
          listenersRestored: process.listenerCount(${JSON.stringify(event)}) === listenersBefore,
        }) + "\\n");
      `;
      const child = spawnSync(process.execPath, ["--eval", source], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          TMUX: "",
          TMUX_IDE_FRAME_OUTPUT: "0",
          TMUX_IDE_MIRROR_DEBUG: "",
          OTUI_DUMP_CAPTURES: "0",
          SHOW_CONSOLE: "0",
        },
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stderr).toBe("");
      expect(child.stdout).toContain("OWNED_DIAGNOSTIC");
      const receipt = child.stdout.split("RENDERER_RECEIPT ").at(-1)!;
      expect(JSON.parse(receipt)).toEqual({
        initiallyVisible: false,
        captured: true,
        visibleAfterError: true,
        retainedBeforeDestroy: true,
        cacheCleared: true,
        restored: true,
        listenersRestored: true,
      });
    },
  );
});

const app = fileURLToPath(new URL("../app.tsx", import.meta.url));
const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const GONE_WITHIN_MS = 2_000;
const owned: { pids: number[]; dir: string }[] = [];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/**
 * The real interface on a real terminal, with a private home. `session: "own"`
 * makes it lead the terminal's session, so closing sends SIGHUP; `"other"`
 * puts it in a session of its own, so nothing but its input can tell it.
 */
async function open(session: "own" | "other") {
  const dir = mkdtempSync(join(tmpdir(), "tmi-gone-"));
  const pids: number[] = [];
  owned.push({ pids, dir });
  const pidFile = join(dir, "pid");
  const wrapper = join(dir, "wrapper.mjs");
  writeFileSync(
    wrapper,
    `import { spawn } from "node:child_process";
     import { writeFileSync } from "node:fs";
     process.on("SIGHUP", () => {});
     const child = spawn(process.execPath, [${JSON.stringify(app)}], { stdio: "inherit", detached: true });
     writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
     child.on("exit", () => process.exit(0));`,
  );
  let painted = 0;
  const child = Bun.spawn([process.execPath, session === "own" ? app : wrapper], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      TERM: "xterm-256color",
      TMUX_TMPDIR: dir,
      TMUX_IDE_HOME: join(dir, "state"),
      TMUX_IDE_DAEMON_INFO_DIR: join(dir, "state"),
      TMUX_IDE_TMUX_SOCKET_PATH: join(dir, "tmux.sock"),
    },
    terminal: {
      cols: 100,
      rows: 30,
      data: (_terminal, data) => void (painted += data.length),
    },
  });
  pids.push(child.pid);
  let pid = child.pid;
  if (session === "other") {
    const started = () => {
      try {
        pid = Number(readFileSync(pidFile, "utf8"));
        return pid > 0;
      } catch {
        return false;
      }
    };
    expect(await until(started, 5_000)).toBe(true);
    pids.push(pid);
  }
  // Painted, then quiet: the interface is up and only its input can wake it.
  expect(await until(() => painted > 4_000, 15_000)).toBe(true);
  let seen = -1;
  await until(() => {
    const quiet = painted === seen;
    seen = painted;
    if (!quiet) Bun.sleepSync(200);
    return quiet;
  }, 5_000);
  expect(alive(pid)).toBe(true);
  return { pid, terminal: child.terminal! };
}

afterEach(async () => {
  for (const { pids, dir } of owned.splice(0)) {
    for (const pid of pids) if (alive(pid)) sendSignal(pid, "SIGKILL");
    const ended = await until(() => !pids.some(alive), 2_000);
    rmSync(dir, { recursive: true, force: true });
    expect(ended).toBe(true);
  }
});

describe("the interface without its terminal", () => {
  it.each(["own", "other"] as const)(
    "is gone within 2 s after its terminal closes (%s session)",
    async (session) => {
      const { pid, terminal } = await open(session);
      terminal.close();
      expect(await until(() => !alive(pid), GONE_WITHIN_MS)).toBe(true);
    },
    30_000,
  );

  it("is gone within 2 s after a hang-up signal while the terminal stays", async () => {
    const { pid } = await open("own");
    sendSignal(pid, "SIGHUP");
    expect(await until(() => !alive(pid), GONE_WITHIN_MS)).toBe(true);
  }, 30_000);

  it("stays when it is only stopped, resumed and left alone", async () => {
    const { pid } = await open("own");
    sendSignal(pid, "SIGSTOP");
    await Bun.sleep(500);
    sendSignal(pid, "SIGCONT");
    await Bun.sleep(GONE_WITHIN_MS);
    expect(alive(pid)).toBe(true);
  }, 30_000);
});
