import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _setExecutor, askTmux, TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { savedSessions } from "./restore-marks.ts";
import { endHoldSession, onServer, restoreWithoutConfig } from "./restore-server.ts";
import { readForRestore, serverStarted, TMUX_ANSWER_MS } from "./restore-tmux-read.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

vi.mock("@tmux-ide/tmux-bridge", async (original) => {
  const bridge = await original<typeof import("@tmux-ide/tmux-bridge")>();
  return { ...bridge, askTmux: vi.fn(bridge.askTmux) };
});

const snapshot: FleetSnapshot = { version: 1, savedAt: "2026-11-10T09:00:00.000Z", sessions: [] };

let dir = "";
let socket = "";
beforeEach(() => {
  dir = mkdtempSync("/tmp/restore-read-");
  socket = join(dir, "s");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `work` on a program in the place of tmux that says this and fails: the last one again and again. */
async function withTmux<T>(says: string[], work: () => T | Promise<T>): Promise<T> {
  says.forEach((words, index) => writeFileSync(join(dir, `say${index + 1}`), `${words}\n`));
  const program = join(dir, "tmux");
  const script = `#!/bin/sh
cd '${dir}'
echo "$*" >> calls
n=$(($(wc -l < calls)))
[ -f "say$n" ] || n=${says.length}
cat "say$n" >&2
exit 1
`;
  writeFileSync(program, script, { mode: 0o755 });
  writeFileSync(join(dir, "calls"), "");
  return onServer(program, socket, async () => work());
}
const calls = () => readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
const ask = () => readForRestore(["list-sessions"]);

it("has nothing when there is no server, or not the session it asks for", async () => {
  for (const words of [
    `error connecting to ${socket} (No such file or directory)`,
    "can't find session: $3",
    "unknown variable: TMUX_IDE_RESTORE_START",
  ])
    expect(await withTmux([words], ask), words).toBe("");
});

it("asks again when the server ended during the question", async () => {
  const gone = `error connecting to ${socket} (No such file or directory)`;
  expect(await withTmux(["server exited unexpectedly", gone], ask)).toBe("");
  expect(calls()).toHaveLength(2);
});

it("stops on every other error, with tmux's words", async () => {
  const refused = `error connecting to ${socket} (Permission denied)`;
  await expect(withTmux([refused], ask)).rejects.toMatchObject({
    code: "TMUX_UNKNOWN",
    message: expect.stringMatching(/^Restore stopped: [^]*Permission denied/u),
  });
});

it("asks the server around the command only with -N", async () => {
  const old = `#!/bin/sh\necho "$*" >> '${dir}/calls'\necho "tmux: unknown option -- N" >&2\nexit 1\n`;
  writeFileSync(join(dir, "old"), old, { mode: 0o755 });
  vi.stubEnv("TMUX_IDE_TMUX_BIN", join(dir, "old"));
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(ask).toThrow(/needs tmux 3\.7 or newer/u);
  const asked = calls().filter((line) => line.includes("list-sessions"));
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(" -N list-sessions");
});

it("tells the question whether the server it started last has ended", async () => {
  const ended = () => vi.mocked(askTmux).mock.lastCall![3]!.serverEnded!();
  const answer = { answer: "no-server" } as const;
  vi.mocked(askTmux).mockReturnValueOnce(answer).mockReturnValueOnce(answer);
  await withTmux([""], async () => {
    const server = spawn("/bin/sleep", ["60"]);
    serverStarted(server.pid!);
    ask();
    expect(ended()).toBe(false);
    server.kill("SIGKILL");
    await once(server, "exit");
    expect(ended()).toBe(true);
    // A new one runs: that the earlier one ended says nothing any more.
    serverStarted(process.pid);
    ask();
    expect(ended()).toBe(false);
  });
});

it("names the limit that was reached, also when it isn't restore's own", async () => {
  const late = new TmuxError("tmux display-message did not answer within 5 s", "TMUX_TIMEOUT");
  vi.mocked(askTmux).mockReturnValueOnce({ answer: "unknown", error: late });
  await expect(withTmux([""], ask)).rejects.toThrow(/within 5 s\. Run this again/u);
  expect(vi.mocked(askTmux).mock.lastCall![3]).toMatchObject({ limitMs: TMUX_ANSWER_MS });
});

it("gives the end of the hidden session a limit as well", async () => {
  const options: unknown[] = [];
  const putBack = _setExecutor(((_file: string, _args: string[], given: unknown) => {
    options.push(given);
    return "";
  }) as unknown as Parameters<typeof _setExecutor>[0]);
  onTestFinished(putBack);
  endHoldSession();
  expect(options).toEqual([expect.objectContaining({ timeout: TMUX_ANSWER_MS })]);
});

it("never ends a server, or calls its sessions gone, when it can't read them", async () => {
  const words = ["server version is too old for client"];
  await expect(withTmux(words, () => savedSessions(snapshot))).rejects.toThrow(/Restore stopped/u);
  const restore = () => Promise.reject(new Error("not reached"));
  await expect(withTmux(words, () => restoreWithoutConfig(snapshot, restore))).rejects.toThrow(
    /Restore stopped/u,
  );
  expect(calls().join("\n")).not.toMatch(/kill-server|new-session/u);
});
