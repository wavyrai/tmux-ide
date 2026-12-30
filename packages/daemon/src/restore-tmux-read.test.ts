import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { _setExecutor } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, expect, it } from "vitest";
import { savedSessions } from "./restore-marks.ts";
import { restoreWithoutConfig } from "./restore-server.ts";
import { askTmux } from "./restore-tmux-read.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

const failed = (stderr: string) => Object.assign(new Error("Command failed"), { stderr });
const snapshot: FleetSnapshot = { version: 1, savedAt: "2026-11-10T09:00:00.000Z", sessions: [] };

let dir = "";
let socket = "";
let calls: string[][] = [];
/** What tmux answers to each call: the last one again and again. */
let answers: (string | Error)[] = [];
let putBack = () => {};
beforeEach(() => {
  dir = mkdtempSync("/tmp/restore-read-");
  socket = join(dir, "s");
  calls = [];
  putBack = _setExecutor(((_file: string, args: string[]) => {
    calls.push(args);
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as Parameters<typeof _setExecutor>[0]);
});
afterEach(() => {
  putBack();
  rmSync(dir, { recursive: true, force: true });
});

const ask = () => askTmux(["list-sessions"]);

it("has nothing when there is no server, or not the session it asks for", () => {
  for (const words of [
    `no server running on ${socket}`,
    `error connecting to ${socket} (No such file or directory)`,
    "can't find session: $3",
    "unknown variable: TMUX_IDE_RESTORE_START",
  ]) {
    answers = [failed(words)];
    expect(ask(), words).toBe("");
  }
});

it("looks again when the server is just ending", () => {
  answers = [failed("server exited unexpectedly"), failed(`no server running on ${socket}`)];
  expect(ask()).toBe("");
  expect(calls).toHaveLength(2);
});

it("stops on every other error, with tmux's words", () => {
  answers = [failed(`error connecting to ${socket} (Permission denied)`)];
  expect(ask).toThrow(/Restore stopped: .*Permission denied/u);
});

it("asks a server that doesn't answer only once", () => {
  answers = [Object.assign(new Error("spawnSync tmux ETIMEDOUT"), { code: "ETIMEDOUT" })];
  expect(ask).toThrow(/no answer in 10 seconds/u);
  expect(calls).toHaveLength(1);
});

it("does not believe that no server runs while a process has the socket", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  try {
    answers = [failed(`no server running on ${socket}`)];
    expect(ask).toThrow(/a server still runs on/u);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  expect(ask()).toBe("");
});

it("never ends a server, or calls its sessions gone, when it can't read them", async () => {
  answers = [failed("server version is too old for client")];
  expect(() => savedSessions(snapshot)).toThrow(/Restore stopped/u);
  const restore = () => Promise.reject(new Error("not reached"));
  await expect(restoreWithoutConfig(snapshot, restore)).rejects.toThrow(/Restore stopped/u);
  expect(calls.flat()).not.toContain("kill-server");
  expect(calls.flat()).not.toContain("new-session");
});
