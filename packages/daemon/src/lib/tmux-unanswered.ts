import { classifyTmuxError, TmuxError } from "@tmux-ide/tmux-bridge";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";

/** Everything that makes a session, an agent or a pane asks tmux with one of these: without blocking the daemon. */
export type SessionTmuxRun = (args: readonly string[]) => Promise<string>;
type AsyncRunner = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

/** What the shared tmux runner says when it knows no reason: nothing for a person to read. */
const NO_REASON = new Set([
  "tmux command failed",
  "tmux is unavailable or its socket is inaccessible",
]);

/** A server runs, or can still run, but nobody gets an answer from it. */
export class TmuxNotAnsweringError extends Error {
  constructor(cause: unknown, nothing = "nothing was started") {
    const [why = "", ...advice] = String((cause as Error).message).split("\n");
    const unsaid = !why || NO_REASON.has(why) || cause instanceof TmuxReadStopped;
    const reason = unsaid ? "" : `: ${why.replace(/\.$/u, "")}`;
    // The command says it in full, with what a person can do.
    const more = advice.length
      ? `, or run "tmux-ide restore --dry-run" to see what you can do`
      : "";
    super(
      `tmux does not answer, so ${nothing}${reason}. Your sessions can still be there. Try again when tmux answers${more}.`,
      { cause },
    );
    this.name = "TmuxNotAnsweringError";
  }
}

/** tmux stopped answering once it was asked to do something. It may still do that. */
export class TmuxOutcomeUnknownError extends TmuxNotAnsweringError {
  constructor(cause: unknown, whether: string) {
    super(cause);
    this.message = `tmux stopped answering, so nobody knows whether ${whether}. Look again when tmux answers.`;
    this.name = "TmuxOutcomeUnknownError";
  }
}

export class TmuxSessionUnknownError extends TmuxOutcomeUnknownError {
  constructor(cause: unknown) {
    super(cause, "the new session was made");
    this.name = "TmuxSessionUnknownError";
  }
}

/** A failure as `runTmuxBinary` gives it. One that isn't tmux's own answer stays as it is. */
export function sessionTmuxError(error: unknown): unknown {
  // It carries what the client wrote so far, often nothing. That is no answer.
  if (error instanceof TmuxReadStopped) return error;
  const byTmux = typeof (error as { stderr?: unknown } | null)?.stderr === "string";
  return byTmux ? classifyTmuxError(error) : error;
}

/** The runner with its failures told apart. */
export function sessionTmuxRun(run: AsyncRunner, signal?: AbortSignal): SessionTmuxRun {
  return async (args) => {
    try {
      return await run(args, signal);
    } catch (error) {
      if (signal?.aborted && !(error instanceof TmuxReadStopped))
        throw new TmuxReadStopped("The daemon stops", { cause: error });
      throw sessionTmuxError(error);
    }
  };
}

/** tmux's own words about a command that it turned down. */
export const saidByTmux = (error: unknown): string =>
  error instanceof TmuxError
    ? `${error.message}\n${String((error.cause as { stderr?: unknown } | undefined)?.stderr ?? "")}`
    : "";

/** Whether tmux gave no answer: the time ran out, or nobody took the question. */
export const tmuxUnanswered = (error: unknown): boolean =>
  error instanceof TmuxReadStopped ||
  error instanceof TmuxNotAnsweringError ||
  (error instanceof TmuxError && error.code === "TMUX_UNAVAILABLE");
