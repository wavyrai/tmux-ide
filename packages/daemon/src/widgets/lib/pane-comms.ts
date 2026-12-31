import { exactTarget } from "@tmux-ide/tmux-bridge/session-target";
import { noInputMessage, PANE_NO_INPUT_FORMAT } from "../../lib/pane-no-input.ts";
import { onTmuxHere } from "../../lib/tmux-here.ts";
import { changeTmux, readTmux } from "@tmux-ide/tmux-bridge";
import type { PaneInfo } from "@tmux-ide/contracts";
import {
  paneBusyStatus,
  paneInputError,
  parseSessionPanes,
  pausesBeforeEnter,
  SESSION_PANE_FORMAT,
  SHELL_COMMANDS,
  type PaneBusyStatus,
} from "../../lib/session-panes.ts";

export type { PaneBusyStatus, PaneInfo };

type TmuxExecutor = (cmd: string, args: string[], options?: { change?: boolean }) => string;

let _executor: TmuxExecutor = (_cmd, args, { change = false } = {}) =>
  onTmuxHere((server) => (change ? changeTmux : readTmux)(server, args));

export function _setExecutor(fn: TmuxExecutor): () => void {
  const prev = _executor;
  _executor = fn;
  return () => {
    _executor = prev;
  };
}

/** The second is without a socket file, as after a restart of the computer. */
const NOT_THERE =
  /no server running|error connecting to .+ \(No such file or directory\)|can't find session/u;

/** Asks tmux something. Empty without the server or the session; never for a change. */
function tmux(...args: string[]): string {
  try {
    return _executor("tmux", ["-u", ...args]).trim();
  } catch (error) {
    const { cause = error } = error as { cause?: unknown };
    const stderr = String((cause as { stderr?: unknown })?.stderr ?? "");
    if (NOT_THERE.test(stderr)) {
      return "";
    }
    throw error;
  }
}

/**
 * Types into a pane, once. A call that ran into its limit isn't repeated: tmux
 * can still carry it out when it goes on.
 */
function sendKeys(paneId: string, ...keys: string[]): void {
  try {
    _executor("tmux", ["-u", "send-keys", "-t", paneId, ...keys], { change: true });
  } catch (error) {
    throw paneInputError(paneId, keys[0] === "Enter" ? "Enter" : "text", error);
  }
}

export function listSessionPanes(session: string): PaneInfo[] {
  let target: string;
  try {
    target = exactTarget((args) => tmux(...args), session);
  } catch {
    return []; // no session has exactly this name
  }
  const output = tmux("list-panes", "-t", target, "-F", SESSION_PANE_FORMAT);
  return parseSessionPanes(output);
}

export function findPaneByTitle(session: string, title: string): string | null {
  const panes = listSessionPanes(session);
  const match = panes.find((p) => p.title === title);
  return match?.id ?? null;
}

export function findPaneByPattern(session: string, pattern: string): string | null {
  const panes = listSessionPanes(session);
  const lower = pattern.toLowerCase();
  const match = panes.find((p) => p.title.toLowerCase().includes(lower));
  return match?.id ?? null;
}

export function findAdjacentPane(session: string, currentPaneId: string): string | null {
  const panes = listSessionPanes(session);
  const currentIdx = panes.findIndex((p) => p.id === currentPaneId);
  if (currentIdx === -1 || panes.length < 2) return null;
  const nextIdx = (currentIdx + 1) % panes.length;
  return panes[nextIdx]!.id;
}

const BUSY_COMMANDS = new Set([
  "claude",
  "codex",
  "vim",
  "nvim",
  "vi",
  "nano",
  "emacs",
  "less",
  "more",
  "top",
  "htop",
  "man",
]);

export function isPaneBusy(session: string, paneId: string): boolean {
  const panes = listSessionPanes(session);
  const pane = panes.find((p) => p.id === paneId);
  if (!pane) return true;
  const cmd = pane.currentCommand.toLowerCase();
  if (SHELL_COMMANDS.has(cmd)) return false;
  if (BUSY_COMMANDS.has(cmd)) return true;
  return true; // unknown command — assume busy
}

export function getPaneBusyStatus(session: string, paneId: string): PaneBusyStatus {
  return paneBusyStatus(listSessionPanes(session).find((pane) => pane.id === paneId));
}

/** Why the pane takes no input now, or null. tmux drops it then, and reports success. */
export function paneNoInputMessage(paneId: string): string | null {
  // Not display-message: a user's hook on that can fail or print by itself.
  const panes = tmux("list-panes", "-t", paneId, "-F", `#{pane_id} ${PANE_NO_INPUT_FORMAT}`);
  const own = panes.split("\n").find((line) => line.startsWith(`${paneId} `));
  return noInputMessage(own?.slice(paneId.length + 1));
}

export function sendText(session: string, paneId: string, text: string): void {
  sendKeys(paneId, "-l", "--", text);
}

// tmux pane ids (e.g. %10) are GLOBAL — they don't take a session prefix.
// `tmux send-keys -t <session>:<%paneId>` makes tmux interpret the
// session prefix and then look up `%paneId` as a window inside that
// session, which fails ("can't find window: %10"). Pass the bare pane id.
export function sendLiteralToPane(_session: string, paneId: string, text: string): void {
  sendKeys(paneId, "-l", "--", text);
}

export function sendEnterToPane(_session: string, paneId: string): void {
  sendKeys(paneId, "Enter");
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Types a command and Enter. Throws, with what did arrive, when tmux doesn't take it. */
export function sendCommand(session: string, paneId: string, command: string): void {
  const status = getPaneBusyStatus(session, paneId);
  sendKeys(paneId, "-l", "--", command);
  for (const ms of pausesBeforeEnter(status, command)) {
    if (ms > 0) sleepMs(ms);
    sendKeys(paneId, "Enter");
  }
}

/** {@link sendCommand} for a panel, which has no place to show why it failed. */
export function offerCommand(session: string, paneId: string, command: string): void {
  try {
    sendCommand(session, paneId, command);
  } catch {
    // The person sees that nothing came.
  }
}

export function openFileInEditor(session: string, paneId: string, filePath: string): void {
  const editor = process.env.EDITOR ?? "vim";
  offerCommand(session, paneId, `${editor} ${filePath}`);
}

export interface TargetOptions {
  title?: string;
  titlePattern?: string;
  paneId?: string;
  selfPaneId?: string;
}

export function resolveTarget(session: string, opts: TargetOptions): string | null {
  if (opts.paneId) return opts.paneId;
  if (opts.title) return findPaneByTitle(session, opts.title);
  if (opts.titlePattern) return findPaneByPattern(session, opts.titlePattern);
  if (opts.selfPaneId) return findAdjacentPane(session, opts.selfPaneId);
  return null;
}

/**
 * Capture the last line of a tmux pane. Uses the mockable executor so tests
 * can intercept the call instead of hitting a real tmux server.
 */
export function captureLastLine(paneId: string): string {
  try {
    return _executor("tmux", ["capture-pane", "-t", paneId, "-p", "-S", "-1"]).trim();
  } catch {
    return "";
  }
}
