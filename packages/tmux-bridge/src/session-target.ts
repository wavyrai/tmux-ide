import { TmuxError } from "./errors.ts";

/**
 * tmux reads a bare session name after `-t` as an exact name, else as the start
 * of one, else as a pattern: with only `twin-long` running, `kill-session -t
 * twin` ends `twin-long`. `=name:` is the form that every command reads as that
 * one session. The colon matters: `=name` alone still matches the start of a
 * name in `list-panes`, `new-window` and `select-window`, and fails for a pane.
 *
 * `=name:` cannot say a name with a `:` in it or a `$` before it, which tmux
 * allows. Those sessions are addressed by id.
 */
const NEEDS_ID = /^\$|:/u;

const notFound = (name: string) =>
  new TmuxError(`No tmux session is named exactly "${name}"`, "SESSION_NOT_FOUND");

declare const TARGET: unique symbol;
/** A finished target, made here. A plain string is one only by a cast. */
export type ExactTarget = string & { readonly [TARGET]: true };
/** A session's name as tmux lists it. Any string fits, a finished target does not. */
export type SessionName = string & { readonly [TARGET]?: never };

/**
 * The target of the session named exactly `name`, for a caller that cannot ask
 * tmux. Throws for a name that only an id can say, and for no name: tmux reads
 * `=:` as the current session.
 */
export function exactName(name: SessionName): ExactTarget {
  if (name === "" || NEEDS_ID.test(name)) throw notFound(name);
  return `=${name}:` as ExactTarget;
}

/** The target of the session with this id, which it keeps under any name. */
export function exactId(id: string): ExactTarget {
  if (!/^\$\d+$/u.test(id)) throw notFound(id);
  return `${id}:` as ExactTarget;
}

const LIST_IDS = ["-u", "list-sessions", "-F", "#{session_id} #{session_name}"];

function idTarget(listing: string, name: string): ExactTarget {
  const line = listing
    .split("\n")
    .find((entry) => entry.slice(entry.indexOf(" ") + 1) === name && /^\$\d+ /u.test(entry));
  if (!line) throw notFound(name);
  return `${line.slice(0, line.indexOf(" "))}:` as ExactTarget;
}

/** Whether only an id can say this name after `-t`. */
export const needsId = (name: string): boolean => name !== "" && NEEDS_ID.test(name);

/** The target of the session named exactly `name`. Asks tmux only for a name that needs an id. */
export function exactTarget(
  run: (args: string[]) => string | Buffer,
  name: SessionName,
): ExactTarget {
  return needsId(name) ? idTarget(run([...LIST_IDS]).toString(), name) : exactName(name);
}

/** Async twin of {@link exactTarget}. */
export async function exactTargetAsync(
  run: (args: string[]) => Promise<string>,
  name: SessionName,
): Promise<ExactTarget> {
  return needsId(name) ? idTarget(await run([...LIST_IDS]), name) : exactName(name);
}
