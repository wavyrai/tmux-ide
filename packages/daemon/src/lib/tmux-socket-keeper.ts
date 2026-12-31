import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { logger } from "./log.ts";

/** macOS deletes at three days. */
export const RENEW_EVERY_MS = 6 * 60 * 60 * 1_000;

/**
 * Sets when the file was last read, and nothing else. When it was last changed
 * has to stay, because the daemon knows a server's socket by it, and Node can't
 * leave it exactly as it was. `-h` follows no link and, as `-c` does, makes no file.
 */
export function touch(path: string, failed: (error: Error) => void) {
  const child = execFile(
    "/usr/bin/touch",
    ["-a", "-h", path],
    { env: {}, timeout: 5_000, killSignal: "SIGKILL" },
    (error) => error && failed(error),
  );
  child.unref();
  return child;
}

/**
 * Keeps macOS from deleting the sockets of servers that run (#1259). When the
 * disk is nearly full, it deletes everything in /tmp that was last read and last
 * changed three days ago, a socket in use as well, and tmux renews neither time.
 * On Linux, systemd-tmpfiles leaves a socket in use alone.
 *
 * It has no timer: the sweep of the servers calls it. It goes by the clock on the
 * wall, so the first sweep after a long sleep renews them.
 */
export function createTmuxSocketKeeper(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly now?: () => number;
    readonly renew?: (...given: Parameters<typeof touch>) => unknown;
    readonly warn?: (path: string, error: Error) => void;
  } = {},
) {
  const { platform = process.platform, now = Date.now, renew = touch } = options;
  const warn =
    options.warn ??
    ((path, error) =>
      logger.warn("tmux-socket", "a socket file could not be kept young", {
        path,
        error: error.message,
      }));
  const renewed = new Map<string, number>();
  let warned = false;
  const failed = (path: string, error: unknown): void => {
    if (!warned) warn(path, error as Error);
    warned = true;
  };
  return {
    /** With the sockets of the servers that run now. */
    keep(sockets: readonly string[]): void {
      if (platform !== "darwin") return;
      for (const path of renewed.keys()) if (!sockets.includes(path)) renewed.delete(path);
      const time = now();
      for (const path of sockets) {
        const age = time - (renewed.get(path) ?? Number.NEGATIVE_INFINITY);
        if (age >= 0 && age < RENEW_EVERY_MS) continue;
        renewed.set(path, time);
        try {
          const file = lstatSync(path);
          if (file.isSocket() && file.uid === process.getuid?.())
            renew(path, (error) => failed(path, error));
        } catch (error) {
          failed(path, error);
        }
      }
    },
  };
}
