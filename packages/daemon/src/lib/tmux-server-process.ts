import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** What a tmux server says about itself: `#{pid}` and `#{start_time}`. */
export interface TmuxServerProcessIdentity {
  readonly pid: string;
  readonly startTime: string;
}

/** PURE. Field 22 of /proc/<pid>/stat. The name before it can hold spaces and brackets. */
export function linuxStartTicks(stat: string): string | null {
  const ticks = stat.slice(stat.lastIndexOf(")") + 1).split(/\s+/u)[20];
  return ticks !== undefined && /^[0-9]+$/u.test(ticks) ? ticks : null;
}

/**
 * When the process with this number started, as the system recorded it. Two
 * readings differ only for two processes: on Linux it counts from the boot,
 * and elsewhere `ps` prints a stored date, so setting the clock changes
 * neither. Null when it can't be read, also when there is no such process.
 */
export async function readProcessStartMark(pid: string): Promise<string | null> {
  if (!/^[1-9][0-9]*$/u.test(pid)) return null;
  try {
    if (process.platform === "linux")
      return linuxStartTicks(await readFile(`/proc/${pid}/stat`, "utf8"));
    const { stdout } = await exec("/bin/ps", ["-o", "lstart=", "-p", pid], {
      env: { LC_ALL: "C", TZ: "UTC" },
      encoding: "utf8",
      timeout: 1_000,
      maxBuffer: 4_096,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const MAX_SERVERS = 64;
/** Failed reads come in series; one look serves those within this time. */
const LOOK_AGAIN_MS = 2_000;

/**
 * Tells a tmux server from a process that got its number after it ended
 * (#1124): by the start mark from when the daemon first saw the server.
 */
export function createTmuxServerProcesses(
  options: {
    readonly readMark?: (pid: string) => Promise<string | null>;
    readonly now?: () => number;
  } = {},
) {
  const readMark = async (pid: string): Promise<string | null> => {
    try {
      return await (options.readMark ?? readProcessStartMark)(pid);
    } catch {
      return null;
    }
  };
  const now = options.now ?? (() => performance.now());
  type Seen = {
    mark: Promise<string | null>;
    /** The last read gave nothing. */
    unread: boolean;
    look: { readonly at: number; readonly other: Promise<boolean | null> } | null;
  };
  const servers = new Map<string, Seen>();
  const read = (seen: Seen, pid: string): void => {
    seen.unread = false;
    seen.mark = readMark(pid).then((mark) => {
      seen.unread = mark === null;
      return mark;
    });
  };
  const keyOf = ({ pid, startTime }: TmuxServerProcessIdentity) => `${pid}:${startTime}`;
  return {
    /**
     * Call this when the server has just answered. It reads until it has a mark,
     * and only here: at any other time another process can have the number.
     */
    remember(identity: TmuxServerProcessIdentity): void {
      const key = keyOf(identity);
      const seen = servers.get(key) ?? { mark: Promise.resolve(null), unread: true, look: null };
      if (seen.unread) read(seen, identity.pid);
      servers.delete(key);
      servers.set(key, seen);
      if (servers.size > MAX_SERVERS) servers.delete(servers.keys().next().value!);
    },
    /** Whether the number now belongs to another process; null when that can't be told. */
    isOther(identity: TmuxServerProcessIdentity): Promise<boolean | null> {
      const seen = servers.get(keyOf(identity));
      if (!seen) return Promise.resolve(null);
      if (!seen.look || now() - seen.look.at >= LOOK_AGAIN_MS)
        seen.look = {
          at: now(),
          other: (async () => {
            const first = await seen.mark;
            const current = first === null ? null : await readMark(identity.pid);
            return current === null ? null : current !== first;
          })(),
        };
      return seen.look.other;
    },
  };
}

/** Of this daemon process, for all its readers. */
export const tmuxServerProcesses = createTmuxServerProcesses();
