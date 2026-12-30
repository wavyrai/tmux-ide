import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

/**
 * What a refused connection means. tmux then says "no server running", but on
 * macOS a server that is paused or very busy refuses as well, once its queue of
 * waiting connections is full. Starting a server there puts a new socket in the
 * place of the old one, and nobody can reach the sessions of the old server.
 */
export interface RefusalProbe {
  readonly platform: NodeJS.Platform;
  /** This user's Unix sockets as `lsof -Fpcn` prints them, or null when it can't say. */
  readonly listSockets: () => string | null;
  readonly pause: (ms: number) => void;
}

export const systemRefusalProbe: RefusalProbe = {
  platform: process.platform,
  listSockets: () => {
    try {
      const user = String(process.getuid?.() ?? 0);
      return execFileSync("/usr/sbin/lsof", ["-w", "-a", "-U", "-u", user, "-Fpcn"], {
        encoding: "utf8",
        // Else it writes an accent as a code.
        env: { ...process.env, LC_ALL: "en_US.UTF-8" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2_000,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch {
      return null;
    }
  },
  pause: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

export interface SocketHolder {
  readonly pid: number;
  readonly program: string;
}

const fileAt = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};

/**
 * Who still has the socket that refused: a process, nobody, or it is unclear.
 *
 * On Linux a refusal is enough. The kernel gives ECONNREFUSED only when no
 * socket is bound to the file or that one doesn't listen; for a full queue the
 * connection waits (unix_stream_connect in net/unix/af_unix.c, connect(2)).
 * lsof is often not installed there, so it is not asked.
 */
export function socketHolder(
  path: string,
  probe: RefusalProbe,
): SocketHolder | "nobody" | "unclear" {
  if (probe.platform === "linux") return "nobody";
  const socket = fileAt(path);
  // lsof shows only this user's processes, and control characters as other text.
  if (!socket || socket.uid !== process.getuid?.() || /\p{Cc}/u.test(path)) return "unclear";
  return holderIn(probe.listSockets(), path, (name) => {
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
 */
export function deletedSocketHolder(
  path: string,
  probe: RefusalProbe,
): SocketHolder | "nobody" | "unclear" {
  if (probe.platform === "linux") return "nobody";
  // As above.
  if (/\p{Cc}/u.test(path)) return "unclear";
  const wanted = inRealFolder(path).normalize();
  return holderIn(probe.listSockets(), path, (name) => inRealFolder(name).normalize() === wanted);
}

function holderIn(
  listing: string | null,
  path: string,
  isSame: (name: string) => boolean,
): SocketHolder | "nobody" | "unclear" {
  // Without a single socket the listing itself didn't work.
  let clear = false;
  let doubt = false;
  let pid = 0;
  let program = "";
  for (const line of listing?.split("\n") ?? []) {
    const value = line.slice(1);
    if (line[0] === "p") pid = Number(value);
    else if (line[0] === "c") program = value;
    else if (line[0] === "n" && value && !value.startsWith("->")) {
      clear = true;
      // lsof doubles a backslash. A single one starts a code for some other character.
      const readable = /^(?:[^\\]|\\\\)*$/u.test(value);
      const name = value.replaceAll("\\\\", "\\");
      if (!readable) doubt = true;
      // Relative to a folder that lsof doesn't tell: this one, or another.
      else if (!isAbsolute(name))
        doubt ||= basename(name).normalize() === basename(path).normalize();
      else if (isSame(name)) return { pid, program };
    }
  }
  return clear && !doubt ? "nobody" : "unclear";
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
  holder: SocketHolder | "unclear",
  executable: string,
): string {
  if (holder === "unclear")
    return [
      `The socket file ${path} is gone, and it isn't clear whether a server still runs there.`,
      "Run this command again: that can be enough. If it isn't:",
      `  See whether a tmux server runs: ${LIST_TMUX}`,
      `  ${WHICH_SERVER}`,
      "  Let each server open its socket: kill -CONT <pid>; kill -USR1 <pid>",
      `  Only if the file is still gone: ${quoted(executable)} -S ${quoted(path)} new-session -d -s _tmux-ide-upgrade sleep 600`,
      "Then run this command again. If you start one while the old one runs, your sessions run twice.",
    ].join("\n");
  const { pid, program } = holder;
  return [
    `a server still runs on ${path}, but the file of its socket is gone: process ${pid} (${program}).`,
    ...(program === "tmux" ? [`  To open its socket again:   kill -USR1 ${pid}`] : []),
  ].join("\n");
}

/** What to tell a person, with what to do next. */
export function refusalMessage(path: string, holder: SocketHolder | "unclear"): string {
  const start = "No new server was started, because it would take the place of the old one.";
  if (holder !== "unclear") {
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
    `tmux refuses connections on ${path}, and it isn't clear whether a server still runs there.`,
    start,
    "Run this command again: that can be enough. If it isn't:",
    `  See whether a tmux server runs: ${LIST_TMUX}`,
    `  ${WHICH_SERVER}`,
    "  If one has a T, it is paused:  kill -CONT <pid>",
    `  If no tmux runs, the file is left over from a crash:   rm ${quoted(path)}`,
    "Then run this command again.",
  ].join("\n");
}
