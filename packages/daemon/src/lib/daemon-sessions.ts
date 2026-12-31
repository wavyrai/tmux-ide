import {
  SESSION_NAMES,
  sessionPresence,
  signalSessionMonitor,
  type SessionPresence,
  type TmuxAnswer,
  TmuxError,
} from "@tmux-ide/tmux-bridge";
import { exactTargetAsync, type SessionName } from "@tmux-ide/tmux-bridge/session-target";
import { askTmuxHereAsync } from "./tmux-here.ts";

const END_LIMIT_MS = 10_000;

/** What became of a session that had to end. */
export type SessionEnd =
  | { readonly result: "ended" | "not-running" }
  /** tmux was never told to end it. */
  | { readonly result: "not-asked"; readonly error: TmuxError }
  /** tmux was told, and didn't say what came of it. It can still end the session, so don't repeat it. */
  | { readonly result: "unknown"; readonly error: TmuxError };

/** What to tell the person after "unknown". */
export const stopUnknown = (session: string, error: TmuxError): string =>
  `Nobody knows whether session "${session}" was stopped: ${error.message}. tmux can still end it, so look again when tmux answers.`;

/** Whether the session runs on the daemon's server, without holding up the daemon. */
export const daemonSessionPresence = async (session: SessionName): Promise<SessionPresence> =>
  sessionPresence(session, await askTmuxHereAsync(["-u", ...SESSION_NAMES]));

/** The folder of the session's current pane, or null without one. Throws when nobody knows. */
export async function daemonSessionCwd(session: SessionName): Promise<string | null> {
  const format = "#{pane_current_path}";
  const asked = await answerTo(async () =>
    askTmuxHereAsync(["-u", "display-message", "-p", "-t", await sessionTarget(session), format]),
  );
  if (asked.answer === "unknown") throw asked.error;
  return (asked.answer === "output" && asked.output.replace(/\n$/u, "")) || null;
}

/** End the session on the daemon's server, and before it the monitor of an older tmux-ide. */
export async function endDaemonSession(session: SessionName): Promise<SessionEnd> {
  const { running, error } = await daemonSessionPresence(session);
  if (running === null) return { result: "not-asked", error };
  if (!running) return { result: "not-running" };
  const monitor = await answerTo(async () =>
    askTmuxHereAsync(["show-option", "-qvt", await sessionTarget(session), "@monitor_pid"]),
  );
  if (monitor.answer === "unknown") return { result: "not-asked", error: monitor.error };
  if (monitor.answer === "output") signalSessionMonitor(monitor.output);
  let heard = false;
  const ended = await answerTo(async () => {
    const args = ["kill-session", "-t", await sessionTarget(session)];
    heard = true;
    return askTmuxHereAsync(args, END_LIMIT_MS);
  });
  if (ended.answer === "output") return { result: "ended" };
  if (ended.answer !== "unknown") return { result: "not-running" };
  // Unavailable is a connection that tmux refused, so it never heard of it.
  heard &&= ended.error.code !== "TMUX_UNAVAILABLE";
  return { result: heard ? "unknown" : "not-asked", error: ended.error };
}

/** Only a name that needs an id costs a question, which can fail like any other. */
export const sessionTarget = (session: SessionName, ask = askTmuxHereAsync) =>
  exactTargetAsync(async (question) => {
    const asked = await ask(question);
    if (asked.answer === "unknown") throw asked.error;
    return asked.answer === "output" ? asked.output : "";
  }, session);

/** The answer to a question, also when only the one for its target failed. */
export async function answerTo(ask: () => Promise<TmuxAnswer>): Promise<TmuxAnswer> {
  try {
    return await ask();
  } catch (error) {
    if (!(error instanceof TmuxError)) throw error;
    if (error.code === "SESSION_NOT_FOUND") return { answer: "no-session" };
    return { answer: "unknown", error };
  }
}
