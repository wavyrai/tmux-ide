/**
 * How a restore asks tmux what runs (#1236). Only a server that is surely not
 * there has no sessions. A frozen server, an unreadable socket or another error
 * says nothing about them: they may all still run, so the restore stops.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { runTmux, TmuxError } from "@tmux-ide/tmux-bridge";
import { IdeError } from "./lib/errors.ts";
import { serverNotRunning } from "./lib/tmux-server-presence.ts";

/** Far more than a busy server takes; a frozen one never answers. */
export const TMUX_ANSWER_MS = 10_000;

/** A server that is ending refuses for a moment before it is gone. */
const LOOKS = 5;
const LOOK_AGAIN_MS = 200;

function realSocket(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/**
 * Whether a process has this socket, also when it refuses connections or its
 * file is gone: macOS refuses for a frozen server, with the same words as for
 * one that isn't there. Throws when that can't be read.
 */
function socketHasServer(path: string): boolean {
  let names: string[];
  if (process.platform === "linux") {
    names = readFileSync("/proc/net/unix", "utf8")
      .split("\n")
      // The fourth field has the flag of a socket that accepts connections.
      .flatMap((line) => /^\S+ \S+ \S+ 00010000 \S+ \S+ +\d+ (.+)$/u.exec(line)?.[1] ?? []);
  } else {
    const listed = spawnSync("/usr/sbin/lsof", ["-nP", "-U", "-Fn"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 5_000,
    });
    if (listed.error) throw listed.error;
    // Status 1 also means that it found nothing.
    if (listed.status !== 0 && listed.status !== 1) throw new Error("lsof failed");
    names = listed.stdout.split("\n").map((line) => line.slice(1));
  }
  const wanted = realSocket(path);
  return names.some((name) => name.startsWith("/") && realSocket(name) === wanted);
}

const printed = (error: unknown): string => {
  const { cause = error } = error as { cause?: unknown };
  const { stderr, message } = cause as { stderr?: unknown; message?: string };
  return (String(stderr ?? "").trim() || message || String(cause)).split("\n")[0]!;
};

/** Why nobody can tell what runs; null when surely no server does. */
function whyUnknown(error: unknown): string | null {
  const words = printed(error);
  if (!serverNotRunning(error)) return words;
  const path = /^(?:no server running on|error connecting to) (.+?)(?: \([^()]*\))?$/u.exec(words);
  try {
    if (!path || !socketHasServer(path[1]!)) return null;
  } catch (failure) {
    return `${words}, and whether its process is gone can't be read (${printed(failure)})`;
  }
  return `a server still runs on ${path[1]}, but it can't be reached`;
}

/**
 * What tmux prints for a command that reads. Empty when there is no server, or
 * not the session or variable that it asks for. Throws when nobody can tell.
 */
export function askTmux(args: string[]): string {
  for (let look = 1; ; look += 1) {
    try {
      return runTmux(args, { timeout: TMUX_ANSWER_MS }).toString();
    } catch (error) {
      if (
        error instanceof TmuxError &&
        ["SESSION_NOT_FOUND", "ENVIRONMENT_VARIABLE_NOT_FOUND"].includes(error.code)
      )
        return "";
      const late = (error as { cause?: { code?: unknown } }).cause?.code === "ETIMEDOUT";
      const why = late ? `no answer in ${TMUX_ANSWER_MS / 1_000} seconds` : whyUnknown(error);
      if (why === null) return "";
      if (late || look === LOOKS)
        throw new IdeError(
          `Restore stopped: tmux doesn't say which sessions run (${why}). They may all still be there. Run this again when tmux answers.`,
          { code: "TMUX_UNKNOWN", exitCode: 1, cause: error as Error },
        );
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOOK_AGAIN_MS);
  }
}
