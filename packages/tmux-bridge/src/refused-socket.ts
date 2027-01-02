import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { runProgram, type ProgramError } from "./run-program.ts";
import { inTurn, value, type Steps } from "./steps.ts";

/**
 * What a refused connection means. tmux then says "no server running", but on
 * macOS a server that is paused or very busy refuses as well, once its queue of
 * waiting connections is full. Starting a server there puts a new socket in the
 * place of the old one, and nobody can reach the sessions of the old server.
 */
export interface RefusalProbe {
  readonly platform: NodeJS.Platform;
  /**
   * This user's Unix sockets as `lsof -Fpcn` prints them. Throws, with the reason, when it can't
   * say; with `late` when it didn't answer in time.
   */
  readonly listSockets: () => string;
  /** The folder that a process works in now, or null when nobody can say. */
  readonly folderOf: (pid: number) => string | null;
  readonly pause: (ms: number) => void;
}

/** {@link RefusalProbe} for the daemon, which must not wait: the same answers, later. */
export interface AsyncRefusalProbe {
  readonly platform: NodeJS.Platform;
  readonly listSockets: () => string | Promise<string>;
  readonly folderOf: (pid: number) => string | null | Promise<string | null>;
  readonly pause: (ms: number) => void | Promise<void>;
}

const LSOF_LIMIT_MS = 2_000;
/** For a second try, when this process itself can have been too busy. It takes about 0.1 s. */
const LSOF_AGAIN_MS = 500;
const LSOF = "/usr/sbin/lsof";
/** Without `-b`, one network disk that hangs makes it wait for 25 s. `-w` hides what `-b` warns of. */
const LSOF_ARGS = ["-b", "-w", "-a"];
const LSOF_MAX_OUTPUT = 8 * 1024 * 1024;
/** Else it writes an accent as a code. */
const lsofEnvironment = () => ({ ...process.env, LC_ALL: "en_US.UTF-8" });
const lsof = (args: readonly string[]): string =>
  execFileSync(LSOF, [...LSOF_ARGS, ...args], {
    encoding: "utf8",
    env: lsofEnvironment(),
    timeout: LSOF_LIMIT_MS,
    killSignal: "SIGKILL",
    maxBuffer: LSOF_MAX_OUTPUT,
    stdio: ["ignore", "pipe", "ignore"],
  });
const lsofAsync = (args: readonly string[], limitMs = LSOF_LIMIT_MS): Promise<string> =>
  runProgram(LSOF, [...LSOF_ARGS, ...args], {
    limitMs,
    environment: lsofEnvironment(),
    maxOutput: LSOF_MAX_OUTPUT,
  });

const socketsArgs = () => ["-U", "-u", String(process.getuid?.() ?? 0), "-Fpcn"];
const folderArgs = (pid: number) => ["-p", String(pid), "-d", "cwd", "-Fn"];
const folderIn = (listing: string) => nameFrom(/^n(\/.*)$/mu.exec(listing)?.[1] ?? "") || null;

/** With an error the list can lack a server, so what it did print doesn't count. */
function lsofFailed(cause: unknown): Error {
  const { code, status, stopped } = cause as Pick<ProgramError, "stopped"> & {
    code?: string | number | null;
    status?: number | null;
  };
  const late = code === "ETIMEDOUT" || stopped === "limit";
  const exit = status ?? (typeof code === "number" ? code : undefined);
  const why = late
    ? `did not answer within ${LSOF_LIMIT_MS / 1000} s`
    : `failed (${exit === undefined ? code : `exit code ${exit}`})`;
  return Object.assign(new Error(`lsof ${why}`, { cause }), { late });
}

export const systemRefusalProbe: RefusalProbe = {
  platform: process.platform,
  listSockets: () => {
    try {
      return lsof(socketsArgs());
    } catch (error) {
      throw lsofFailed(error);
    }
  },
  folderOf: (pid) => {
    try {
      return folderIn(lsof(folderArgs(pid)));
    } catch {
      return null;
    }
  },
  pause: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

export const asyncRefusalProbe: AsyncRefusalProbe = {
  platform: process.platform,
  listSockets: () =>
    lsofAsync(socketsArgs())
      .catch((error) => {
        if ((error as ProgramError).stopped !== "limit") throw error;
        // It can have answered in time, while this process was too busy to read it.
        // Whatever goes wrong now, the first answer was late: that is what counts.
        return lsofAsync(socketsArgs(), LSOF_AGAIN_MS).catch(() => {
          throw error;
        });
      })
      .catch((error) => {
        throw lsofFailed(error);
      }),
  folderOf: (pid) => lsofAsync(folderArgs(pid)).then(folderIn, () => null),
  pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface SocketHolder {
  readonly pid: number;
  readonly program: string;
}

/** Nobody can say who has the socket, and why not. */
export interface Unclear {
  readonly unclear: string;
  /** lsof didn't answer in time. */
  readonly late?: true;
}

const fileAt = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};

/** lsof writes some of these as other text: ^A can be one character or two. */
const CONTROL = /\p{Cc}/u;
const UNREADABLE: Unclear = { unclear: "its path has a control character" };

/**
 * Who still has the socket that refused: a process, nobody, or it is unclear.
 *
 * On Linux a refusal is enough. The kernel gives ECONNREFUSED only when no
 * socket is bound to the file or that one doesn't listen; for a full queue the
 * connection waits (unix_stream_connect in net/unix/af_unix.c, connect(2)).
 * lsof is often not installed there, so it is not asked.
 */
export const socketHolder = (
  path: string,
  probe: RefusalProbe,
): SocketHolder | "nobody" | Unclear => inTurn(lookForHolder(path, probe));

/** {@link socketHolder} in steps, for a caller that must not wait as well. */
export function* lookForHolder(
  path: string,
  probe: AsyncRefusalProbe,
): Steps<SocketHolder | "nobody" | Unclear> {
  if (probe.platform === "linux") return "nobody";
  const socket = fileAt(path);
  if (!socket) return { unclear: "the socket file is gone" };
  // lsof shows only this user's processes.
  if (socket.uid !== process.getuid?.()) return { unclear: "the socket is another user's" };
  if (CONTROL.test(path)) return UNREADABLE;
  return yield* holderIn(probe, path, (name) => {
    const other = fileAt(name);
    return other?.ino === socket.ino && other.dev === socket.dev;
  });
}

const inRealFolder = (path: string): string => {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
};

/**
 * Who still has a socket whose file is gone: macOS cleans up /tmp, and the
 * server goes on. Only its name is left to compare. Not looked for on Linux.
 *
 * With `certain`, only a process that lsof lists with that absolute path counts,
 * and no answer in time: a server can be there then.
 */
export function* lookForDeletedHolder(
  path: string,
  probe: AsyncRefusalProbe,
  certain = false,
): Steps<SocketHolder | "nobody" | Unclear> {
  if (probe.platform === "linux") return "nobody";
  if (CONTROL.test(path)) return certain ? "nobody" : UNREADABLE;
  const wanted = inRealFolder(path).normalize();
  const holder = yield* holderIn(
    certain ? { ...probe, folderOf: () => null } : probe,
    path,
    (name) => inRealFolder(name).normalize() === wanted,
  );
  const doubt = typeof holder === "object" && "unclear" in holder && !holder.late;
  return certain && doubt ? "nobody" : holder;
}

const CODES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * The name that lsof means: it doubles a backslash, and writes what it can't
 * print as \n, or as \xe2 for each byte (safestrprt in lsof's misc.c). Null
 * for a code that isn't one of those.
 */
function nameFrom(text: string): string | null {
  let known = true;
  const bytes = Buffer.from(text).toString("latin1");
  const name = bytes.replace(/\\(x[0-9a-f]{2}|[^]|$)/gu, (_, code: string) => {
    if (code.length === 3) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    const character = code === "\\" ? code : CODES[code];
    known &&= character !== undefined;
    return character ?? "";
  });
  return known ? Buffer.from(name, "latin1").toString() : null;
}

function* holderIn(
  probe: AsyncRefusalProbe,
  path: string,
  isSame: (name: string) => boolean,
): Steps<SocketHolder | "nobody" | Unclear> {
  let listing: string;
  try {
    listing = yield* value(probe.listSockets());
  } catch (error) {
    const { message, late } = error as Error & { late?: boolean };
    return { unclear: message, ...(late && { late }) };
  }
  // Without a single socket the listing itself didn't work.
  let doubt: string | null = "lsof listed no socket at all";
  let pid = 0;
  let program = "";
  let first = true;
  for (const line of listing.split("\n")) {
    const text = line.slice(1);
    if (line[0] === "p") pid = Number(text);
    else if (line[0] === "c") program = text;
    else if (line[0] === "n" && text && !text.startsWith("->")) {
      if (first) doubt = null;
      first = false;
      const name = nameFrom(text);
      if (name === null) {
        doubt ??= `process ${pid} (${program}) has a socket with an unreadable name, ${text}`;
      } else if (isAbsolute(name)) {
        if (isSame(name)) return { pid, program };
      } else if (basename(name).normalize() === basename(path).normalize()) {
        // Relative to the folder where the process was when it opened the socket.
        const folder = yield* value(probe.folderOf(pid));
        if (folder !== null && isSame(join(folder, name))) return { pid, program };
        // It can have gone to another folder since. For tmux that counts: its
        // sessions would be out of reach. Another program has none to lose, and
        // else it would block every start for as long as it runs.
        if (folder === null || /tmux/iu.test(program))
          doubt ??= `process ${pid} (${program}) has a socket called ${name}, and nobody can say in which folder`;
      }
    }
  }
  return doubt === null ? "nobody" : { unclear: doubt };
}

/** For a line that a person can paste into a shell. */
export const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

/**
 * Shows every process that can be a tmux server; a server that is left out could
 * be started twice. On Linux tmux calls itself "tmux: server" or "tmux: client"
 * (proc_start in proc.c). On macOS both are "tmux": a server has parent 1, unless
 * it was started with -D, so clients are shown as well, after the servers. The
 * program can also have a version in its name, such as tmux-3.7.
 */
const LIST_TMUX = `ps -axo pid,ppid,stat,comm | awk '$0 ~ "[ /]tmux[^/]*$" && $0 !~ "[ /]tmux(-ide[^/]*|: client)$"' | sort -k2n`;
const WHICH_SERVER = `A server has parent 1 (second column), is called "tmux: server", or was started with -D.`;

/**
 * What to tell a person when the socket's file is gone. The session in the last
 * line is the one that restore ends by itself, HOLD_SESSION in restore-server.ts.
 */
export function deletedMessage(
  path: string,
  holder: SocketHolder | Unclear,
  executable: string,
): string {
  if ("unclear" in holder)
    return [
      `There is no socket file at ${path}, and it isn't clear whether a server still runs there: ${holder.unclear}.`,
      "Run this command again: that can be enough. If it isn't:",
      `  See whether a tmux server runs: ${LIST_TMUX}`,
      `  ${WHICH_SERVER}`,
      "  Let each server open its socket: kill -CONT <pid>; kill -USR1 <pid>",
      `  Only if there is still no file: ${quoted(executable)} -S ${quoted(path)} new-session -d -s _tmux-ide-upgrade sleep 600`,
      "Then run this command again. If you start one while the old one runs, your sessions run twice.",
    ].join("\n");
  const { pid, program } = holder;
  const why = `a server still runs on ${path}, but the file of its socket is gone: process ${pid} (${program}).`;
  // In one line: the daemon passes on only the first.
  return program === "tmux"
    ? `${why} To open its socket again, run "kill -USR1 ${pid}" in a terminal.`
    : why;
}

/** What to tell a person, with what to do next. */
export function refusalMessage(path: string, holder: SocketHolder | Unclear): string {
  const start = "No new server was started, because it would take the place of the old one.";
  if (!("unclear" in holder)) {
    const { pid, program } = holder;
    if (program !== "tmux")
      return [
        `tmux refuses connections on ${path}, and process ${pid} (${program}) has that socket.`,
        "That isn't tmux. No tmux server was started, because it would take its place.",
        `  See what it is:   ps -o pid,stat,command -p ${pid}`,
        "Stop that program, or set TMUX_TMPDIR to another folder. Then run this command again.",
      ].join("\n");
    return [
      `tmux refuses connections on ${path}, but process ${pid} (${program}) still has that socket.`,
      `Your sessions can still be there. ${start}`,
      `  See how it is:                 ps -o pid,stat,command -p ${pid}`,
      `  T under STAT means paused:     kill -CONT ${pid}`,
      `  If tmux still refuses then:    kill -USR1 ${pid}   (tmux opens its socket again)`,
      "Then run this command again.",
    ].join("\n");
  }
  return [
    `tmux refuses connections on ${path}, and it isn't clear whether a server still runs there: ${holder.unclear}.`,
    start,
    "Run this command again: that can be enough. If it isn't:",
    `  See whether a tmux server runs: ${LIST_TMUX}`,
    `  ${WHICH_SERVER}`,
    "  If one has a T, it is paused:  kill -CONT <pid>",
    `  If no tmux runs, the file is left over from a crash:   rm ${quoted(path)}`,
    "Then run this command again.",
  ].join("\n");
}
