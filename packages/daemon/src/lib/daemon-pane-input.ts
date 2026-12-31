import { TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import type { SessionName } from "@tmux-ide/tmux-bridge/session-target";
import type { PaneInfo } from "@tmux-ide/contracts";
import { answerTo, sessionTarget } from "./daemon-sessions.ts";
import type { IdeError } from "./errors.ts";
import { noInputMessage, PANE_NO_INPUT_FORMAT } from "./pane-no-input.ts";
import {
  paneBusyStatus,
  paneInputError,
  parseSessionPanes,
  pausesBeforeEnter,
  SESSION_PANE_FORMAT,
  type PaneBusyStatus,
} from "./session-panes.ts";
import { askTmuxHereAsync } from "./tmux-here.ts";

const TYPE_LIMIT_MS = 10_000;
/** A caller who left within this time sent a text without waiting for the answer. */
const GAVE_UP_AFTER_MS = 1_000;

export interface PaneInput {
  readonly session: SessionName;
  readonly paneId: string;
  readonly text: string;
  readonly enter: boolean;
  /** For an agent: on one line, and with the time that it needs before Enter. */
  readonly message?: boolean;
  /**
   * Who asked for it, and since when (`performance.now()`). When they left and
   * the text waited long, they gave up and may send it again, so it isn't typed.
   */
  readonly caller?: { readonly signal: AbortSignal; readonly since: number };
}

export type PaneInputResult =
  | { readonly result: "sent"; readonly busyStatus: PaneBusyStatus }
  | { readonly result: "no-pane" | "caller-left" }
  /** The pane is in a tmux mode or takes no input, so nothing was sent. */
  | { readonly result: "no-input"; readonly message: string }
  /** Nobody knows what arrived, or only the text did. Don't send it again. */
  | { readonly result: "unknown" | "without-enter" | "nothing-sent"; readonly error: IdeError };

/**
 * Types into the panes of the daemon's server without holding up the daemon.
 * What goes to one pane goes in turn, each with its Enter. Nothing is typed twice.
 */
export function createDaemonPaneInput(
  options: {
    readonly ask?: (args: readonly string[], limitMs?: number) => Promise<TmuxAnswer>;
    readonly pause?: (ms: number) => Promise<void>;
  } = {},
) {
  const {
    ask = askTmuxHereAsync,
    pause = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options;
  const turns = new Map<string, Promise<unknown>>();

  /** The panes of the session's current window. Throws when nobody knows. */
  const look = async (session: SessionName) => {
    const format = `${SESSION_PANE_FORMAT}\t${PANE_NO_INPUT_FORMAT}`;
    const asked = await answerTo(async () =>
      ask(["-u", "list-panes", "-t", await sessionTarget(session, ask), "-F", format]),
    );
    if (asked.answer === "unknown") throw asked.error;
    const lines = asked.answer === "output" ? asked.output : "";
    return { lines, panes: parseSessionPanes(lines) };
  };

  const type = async (paneId: string, ...keys: string[]): Promise<IdeError | null> => {
    const key = keys[0] === "Enter" ? "Enter" : "text";
    const now = await ask(["-u", "send-keys", "-t", paneId, ...keys], TYPE_LIMIT_MS);
    if (now.answer === "output") return null;
    const gone = new TmuxError("The pane is gone.", "SESSION_NOT_FOUND");
    return paneInputError(paneId, key, now.answer === "unknown" ? now.error : gone);
  };

  const send = async (input: PaneInput): Promise<PaneInputResult> => {
    const { session, paneId, enter, message = false, caller } = input;
    // It can have waited for its turn, so what the caller saw of the pane is old.
    const { lines, panes } = await look(session);
    const pane = panes.find(({ id }) => id === paneId);
    if (!pane) return { result: "no-pane" };
    const row = lines.split("\n").find((line) => line.startsWith(`${paneId}\t`));
    const noInput = noInputMessage(row?.split("\t").at(-1));
    if (noInput) return { result: "no-input", message: noInput };
    if (caller?.signal.aborted && performance.now() - caller.since > GAVE_UP_AFTER_MS)
      return { result: "caller-left" };

    const busyStatus = paneBusyStatus(pane);
    const oneLine = message && busyStatus === "agent";
    const text = oneLine ? input.text.replace(/\n+/g, " ").trim() : input.text;
    let error = await type(paneId, "-l", "--", text);
    const unknown = () => error?.code === "PANE_INPUT_UNKNOWN";
    if (error) return { result: unknown() ? "unknown" : "nothing-sent", error };
    for (const ms of enter ? (message ? pausesBeforeEnter(busyStatus, text) : [0]) : []) {
      if (ms > 0) await pause(ms);
      error = await type(paneId, "Enter");
      if (error) return { result: unknown() ? "unknown" : "without-enter", error };
    }
    return { result: "sent", busyStatus };
  };

  return {
    panes: async (session: SessionName): Promise<PaneInfo[]> => (await look(session)).panes,
    send(input: PaneInput): Promise<PaneInputResult> {
      const before = turns.get(input.paneId) ?? Promise.resolve();
      const mine = before.catch(() => undefined).then(() => send(input));
      turns.set(input.paneId, mine);
      const done = () => {
        if (turns.get(input.paneId) === mine) turns.delete(input.paneId);
      };
      mine.then(done, done);
      return mine;
    },
  };
}

export type DaemonPaneInput = ReturnType<typeof createDaemonPaneInput>;
