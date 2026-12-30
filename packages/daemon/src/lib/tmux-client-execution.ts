import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  askTmux,
  changeTmux,
  changeTmuxAsync,
  quoted,
  TmuxError,
  type TmuxServer,
} from "@tmux-ide/tmux-bridge";
import { plainTmuxTarget, resolveRuntimeNamespace } from "./runtime-namespace.ts";
import {
  resolveBundledTmux,
  bundledTmuxResourceEnvironment,
  withBundledTmuxResources,
} from "./bundled-tmux.ts";
import { requireSupportedTmuxVersion } from "./tmux-version.ts";

export function resolveTmuxExecutable(): string {
  if (resolveRuntimeNamespace().development) return resolveBundledTmux()!;
  const configured = process.env.TMUX_IDE_TMUX_BIN;
  if (!configured) {
    const bundled = resolveBundledTmux();
    if (bundled) return bundled;
  }
  const candidates = configured
    ? [configured]
    : (process.env.PATH ?? "")
        .split(delimiter)
        // Empty and relative PATH entries mean the daemon/project cwd. They
        // are never executable authority for a privileged tmux mutation.
        .filter((entry) => entry.length > 0 && isAbsolute(entry))
        .map((entry) => join(entry, "tmux"));
  for (const candidate of candidates) {
    try {
      if (!isAbsolute(candidate)) continue;
      accessSync(candidate, constants.X_OK);
      const canonical = realpathSync(candidate);
      if (statSync(canonical).isFile()) return canonical;
    } catch {
      // Continue to the next daemon-start candidate.
    }
  }
  throw noTmux(configured);
}

/** Every command shows this message as it is. */
function noTmux(configured: string | undefined): TmuxError {
  return new TmuxError(
    configured
      ? `TMUX_IDE_TMUX_BIN names no tmux that can run: ${configured}\nSet it to the full path of one, or unset it.`
      : "No tmux was found. Install tmux, or set TMUX_IDE_TMUX_BIN to its full path.",
    "TMUX_NOT_FOUND",
  );
}

const SAFE_TERMINAL_VALUE = /^(?:xterm|screen|tmux|rxvt|vt100|ansi)[A-Za-z0-9+._-]{0,58}$/u;
const SAFE_LOCALE_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/u;

/**
 * The pinned tmux client receives only presentation metadata. Everything else
 * is denied by omission: PATH/HOME/SHELL, TMUX/TMUX_PANE/TMUX_TMPDIR, shell
 * startup hooks, dynamic-loader variables, Node options, and project secrets
 * cannot redirect authority or inject code into this daemon-owned execution.
 */
export function tmuxClientEnvironment(
  source: NodeJS.ProcessEnv,
  executable?: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    TERM: SAFE_TERMINAL_VALUE.test(source.TERM ?? "") ? source.TERM : "xterm-256color",
    // A pinned runner may be the first tmux client and therefore create the
    // server. Never let a headless parent (`TERM=dumb`, `NO_COLOR=1`) become
    // the global environment inherited by every later interactive child.
    COLORTERM: "truecolor",
  };
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"] as const) {
    const value = source[name];
    if (value && SAFE_LOCALE_VALUE.test(value)) environment[name] = value;
  }
  return { ...environment, ...bundledTmuxResourceEnvironment(executable) };
}

/**
 * The socket an ordinary tmux client reaches, or null inside tmux (where the
 * server exists by definition). Ordinary clients pass no -S or -L in
 * production, so this is tmux's own rule: $TMUX, else the default socket.
 */
export function ordinaryTargetSocket(environment: NodeJS.ProcessEnv): string | null {
  if (environment.TMUX) return null;
  const uid = process.getuid?.() ?? 0;
  return join(environment.TMUX_TMPDIR || "/tmp", `tmux-${uid}`, "default");
}

const answering = new Set<string>();

/**
 * Does a server answer on this socket? A socket file alone is not enough: a
 * server that crashed leaves one behind. `probe` asks with `list-sessions`,
 * which never starts a server. A running server is remembered for the process.
 */
export function serverAnswers(socket: string, probe: string): boolean {
  if (answering.has(socket)) return true;
  try {
    if (!statSync(socket).isSocket()) return false;
  } catch {
    return false;
  }
  try {
    execFileSync(probe, ["-S", socket, "list-sessions", "-F", "#{pid}"], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 3000,
      env: withBundledTmuxResources(probe, process.env),
    });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    // A refused connection is a stale socket. Anything else (a protocol
    // mismatch, a timeout) means something is there: keep the PATH client.
    if (/no server running|error connecting|connection refused|no such file/iu.test(stderr))
      return false;
  }
  answering.add(socket);
  return true;
}

/** The tmux that comes with this tmux-ide. */
const ownTmux = (environment: NodeJS.ProcessEnv): string | null =>
  resolveBundledTmux([
    ...(environment.TMUX_IDE_CLI ? [environment.TMUX_IDE_CLI] : []),
    fileURLToPath(import.meta.url),
  ]);

export interface OrdinaryTmuxClientOptions {
  /** Whether a server answers on this socket. Defaults to {@link serverAnswers}. */
  readonly serverRunning?: (socket: string) => boolean;
  /** The validated bundled executable, or null. */
  readonly bundled?: () => string | null;
  /**
   * The client goes to a server that runs, or first asks whether one does. The
   * tmux on the PATH then does, as it is: choosing one that may start a server
   * checks every file of the bundled tmux, which takes about 120 ms.
   */
  readonly startsNoServer?: boolean;
}

/**
 * Ordinary CLI commands retain PATH selection for a running server. When no
 * server runs, the next command starts one, so bundled tmux goes first: a
 * Homebrew client must not start a reduced-feature server (#766).
 * TMUX_IDE_TMUX_BIN always wins.
 */
export function resolveOrdinaryTmuxClient(
  environment: NodeJS.ProcessEnv,
  cwd?: string | URL,
  options: OrdinaryTmuxClientOptions = {},
): {
  executable: string;
  environment: NodeJS.ProcessEnv;
} {
  const bundled = options.bundled ?? (() => ownTmux(environment));
  const configured = environment.TMUX_IDE_TMUX_BIN;
  if (!configured && !options.startsNoServer) {
    const socket = ordinaryTargetSocket(environment);
    if (socket !== null) {
      let starter: string | null = null;
      try {
        starter = bundled();
      } catch {
        // An invalid bundle falls back to the PATH client below.
      }
      const running = options.serverRunning ?? ((at: string) => serverAnswers(at, starter!));
      if (starter && !running(socket))
        return { executable: starter, environment: withBundledTmuxResources(starter, environment) };
    }
  }
  const candidates = configured
    ? [configured]
    : (environment.PATH ?? "/usr/bin:/bin").split(delimiter).map((entry) => {
        if (isAbsolute(entry)) return resolve(entry, "tmux");
        // A relative or empty entry needs the current directory; a deleted
        // one (#585) skips it instead of failing every tmux call.
        try {
          return resolve(
            cwd instanceof URL ? fileURLToPath(cwd) : (cwd ?? process.cwd()),
            entry,
            "tmux",
          );
        } catch {
          return "";
        }
      });
  let executable: string | undefined;
  for (const candidate of candidates) {
    try {
      if (!isAbsolute(candidate)) continue;
      accessSync(candidate, constants.X_OK);
      const canonical = realpathSync(candidate);
      if (statSync(canonical).isFile()) {
        executable = canonical;
        break;
      }
    } catch {
      /* Try the next ordinary PATH candidate. */
    }
  }
  if (executable && options.startsNoServer) return { executable, environment };
  if (!executable && !configured) executable = bundled() ?? undefined;
  if (!executable) throw noTmux(configured);
  return { executable, environment: withBundledTmuxResources(executable, environment) };
}

/**
 * The tmux server around a command or a panel, for the one entry that starts
 * tmux (#1198). A development instance has its own socket. Otherwise it is the
 * server that tmux picks itself: the one of $TMUX, else the default one.
 *
 * Not for the daemon: that has its own server, and may never pick one here.
 * And not to start a server with; see {@link tmuxServerToStart}.
 */
export const surroundingTmuxServer = (): TmuxServer => serverAround({ startsNoServer: true });

/** The same server, once it is known not to run: with the tmux that may start it. */
export const tmuxServerToStart = (): TmuxServer => serverAround({});

/**
 * Run a command on the server around it. When the tmux on the PATH is too old,
 * it runs again with ours. That is safe: the old one refused the first call.
 * `toStart` gives the server with the tmux that may start it.
 */
export function onSurroundingTmux<T>(run: (server: TmuxServer, toStart: () => TmuxServer) => T): T {
  const server = surroundingTmuxServer();
  try {
    return run(server, tmuxServerToStart);
  } catch (error) {
    const own = withOwnTmux(server, error);
    return run(own, () => own);
  }
}

/** {@link onSurroundingTmux} for work that doesn't hold up the process. */
export async function onSurroundingTmuxAsync<T>(
  run: (server: TmuxServer, toStart: () => TmuxServer) => Promise<T>,
): Promise<T> {
  const server = surroundingTmuxServer();
  try {
    return await run(server, tmuxServerToStart);
  } catch (error) {
    const own = withOwnTmux(server, error);
    return run(own, () => own);
  }
}

/**
 * `new-session`, which starts a server only when there surely is none. tmux is
 * asked about that only after it refused, so a server that runs gets one call.
 */
export function newSession(
  server: TmuxServer,
  toStart: () => TmuxServer,
  args: readonly string[],
): { readonly server: TmuxServer; readonly output: string } {
  try {
    return { server, output: changeTmux(server, args) };
  } catch (error) {
    const next = afterRefusal(server, toStart, error);
    return { server: next.server, output: changeTmux(next.server, args, next) };
  }
}

/** {@link newSession} without holding up the process, except for the check after a refusal. */
export async function newSessionAsync(
  server: TmuxServer,
  toStart: () => TmuxServer,
  args: readonly string[],
): Promise<string> {
  try {
    return await changeTmuxAsync(server, args);
  } catch (error) {
    const next = afterRefusal(server, toStart, error);
    return changeTmuxAsync(next.server, args, next);
  }
}

/** How to repeat a call that did nothing, because tmux refused it. */
function afterRefusal(server: TmuxServer, toStart: () => TmuxServer, error: unknown) {
  if (!(error instanceof TmuxError) || error.code !== "TMUX_UNAVAILABLE") throw error;
  const now = askTmux(server, ["list-sessions"]);
  if (now.answer === "unknown") throw now.error;
  const mayStartServer = now.answer === "no-server";
  return { server: mayStartServer ? toStart() : server, mayStartServer };
}

/** After `tooOld`: the same server through our own tmux, unless that server is too old itself. */
function withOwnTmux(server: TmuxServer, tooOld: unknown): TmuxServer {
  if (!(tooOld instanceof TmuxError) || tooOld.code !== "TMUX_TOO_OLD") throw tooOld;
  // A tmux that a person chose is never replaced.
  if (server.environment.TMUX_IDE_TMUX_BIN) throw tooOld;
  let executable: string | null = null;
  try {
    executable = ownTmux(server.environment);
  } catch {
    // An invalid bundle is no help here.
  }
  if (!executable) throw tooOld;
  const environment = withBundledTmuxResources(executable, server.environment);
  const own = { ...server, executable, environment };
  const running = askTmux(own, ["display-message", "-p", "#{version}"]);
  if (running.answer === "unknown") throw running.error;
  if (running.answer !== "output") return own;
  const version = running.output.trim();
  try {
    requireSupportedTmuxVersion(version);
  } catch {
    const end = [quoted(server.executable), server.select[0], quoted(server.select[1])].join(" ");
    throw new TmuxError(
      [
        `The tmux server that runs is version ${version || "unknown"}, and tmux-ide needs 3.7 or newer.`,
        `The tmux on your PATH is too old as well: ${server.executable}`,
        "  End the server when you're done with its sessions, because this closes them:",
        `    ${end} kill-server`,
        "Then run this command again. It starts the tmux that comes with tmux-ide.",
      ].join("\n"),
      "TMUX_TOO_OLD",
      { cause: tooOld },
    );
  }
  return own;
}

function serverAround(options: OrdinaryTmuxClientOptions): TmuxServer {
  if (plainTmuxTarget() !== null)
    throw new Error("The daemon uses its own tmux server, not the one around it");
  const environment = process.env;
  const { development, tmuxSocket } = resolveRuntimeNamespace();
  if (development) {
    if (tmuxSocket.kind !== "path") throw new Error("Missing development tmux socket");
    const executable = resolveTmuxExecutable();
    return { executable, environment, select: ["-S", tmuxSocket.path] };
  }
  // As tmux reads it: up to the first comma.
  const socket = environment.TMUX?.split(",", 1)[0];
  return {
    ...resolveOrdinaryTmuxClient(environment, undefined, options),
    select: socket ? ["-S", socket] : ["-L", "default"],
  };
}
