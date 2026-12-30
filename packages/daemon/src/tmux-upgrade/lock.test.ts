import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { processStart } from "../lib/process-identity.ts";
import { takeUpgradeLock, type UpgradeLock } from "./lock.ts";

let home = "";
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), "upgrade-lock-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const folder = () => join(home, "upgrade-locks", readdirSync(join(home, "upgrade-locks"))[0]!);
const SOCKET = "/tmp/tmux-1000/default";
const ticket = (pid: number, start = processStart(pid)) => `${pid}-${start.replace(/\W+/gu, "_")}`;

it("is held by another living process, and free once that has ended", async () => {
  const mine = takeUpgradeLock(home, SOCKET) as UpgradeLock;
  mine.release();
  expect(readdirSync(folder())).toEqual([]);
  const other = spawn("/bin/sleep", ["60"]);
  const ended = new Promise((resolve) => other.on("exit", resolve));
  writeFileSync(join(folder(), ticket(other.pid!)), "");
  expect(takeUpgradeLock(home, SOCKET)).toEqual({ heldBy: other.pid });
  // The one that was refused leaves nothing behind.
  expect(readdirSync(folder())).toEqual([ticket(other.pid!)]);
  // Killed, so it can't clean up after itself.
  other.kill("SIGKILL");
  await ended;
  const again = takeUpgradeLock(home, SOCKET);
  expect(again).not.toHaveProperty("heldBy");
  expect(readdirSync(folder())).toEqual([ticket(process.pid)]);
});

it("does not mistake a new process with an old pid for the holder", () => {
  (takeUpgradeLock(home, SOCKET) as UpgradeLock).release();
  writeFileSync(join(folder(), ticket(process.ppid, "Mon Jan 1 00:00:00 2001")), "");
  expect(takeUpgradeLock(home, SOCKET)).not.toHaveProperty("heldBy");
});

it("stays held by the worker after the command ends", async () => {
  const worker = spawn("/bin/sleep", ["60"]);
  const lock = takeUpgradeLock(home, SOCKET) as UpgradeLock;
  lock.share(worker.pid!);
  lock.release();
  expect(takeUpgradeLock(home, SOCKET)).toEqual({ heldBy: worker.pid });
  worker.kill("SIGKILL");
  await new Promise((resolve) => worker.on("exit", resolve));
});

it("is one lock per server, however its socket is written", () => {
  mkdirSync(join(home, "real"));
  symlinkSync(join(home, "real"), join(home, "link"));
  takeUpgradeLock(home, join(home, "real", "s"));
  takeUpgradeLock(home, join(home, "link", "s"));
  takeUpgradeLock(home, join(home, "real", "other"));
  expect(readdirSync(join(home, "upgrade-locks"))).toHaveLength(2);
});
