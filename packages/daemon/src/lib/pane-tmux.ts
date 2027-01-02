import { TmuxError } from "@tmux-ide/tmux-bridge";
import { randomBytes } from "node:crypto";
import { exactTargetAsync, needsId, type ExactTarget } from "@tmux-ide/tmux-bridge/session-target";
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import type { NativeOperationSessionGuard } from "./native-operation-command.ts";
import type { WorkspaceTmuxAsyncRunOptions } from "./workspace-pane-creation.ts";
import { PANE_NO_INPUT_FORMAT } from "./pane-no-input.ts";
import { tmuxWord } from "./tmux-word.ts";
import { nextRisingNumber, risingNumberFormat } from "./tmux-rising-number.ts";

/** The number of the newest send or read that a pane carried out. */
export const PANE_ORDER_OPTION = "@tmux_ide_order";

const MAX_NUMBERED_PANES = 4096;

export type PaneCommandRefusal =
  /** The caller may not do this any more. The cause is what `authorize` threw. */
  | "not-authorized"
  /** The command never reached tmux, or tmux could not find a living pane for it. */
  | "not-delivered"
  | "server-changed"
  | "session-changed"
  | "session-missing"
  /** The pane is still there, but its program has ended. */
  | "pane-dead"
  /** The pane is in a tmux mode or its input is off: tmux would drop what is typed. */
  | "pane_in_mode"
  | "pane_input_off"
  /** The pane has carried out a newer send or read. */
  | "out-of-order"
  /** One of the `require` conditions did not hold. */
  | "state-changed";

/**
 * tmux did not carry the command out, or its pane closed under it. Any other
 * failure leaves open whether it did.
 */
export class PaneCommandRefused extends Error {
  constructor(
    readonly reason: PaneCommandRefusal,
    options?: ErrorOptions,
  ) {
    super(`tmux did not run the pane command: ${reason}`, options);
    this.name = "PaneCommandRefused";
  }
}

export interface PaneCommand {
  readonly paneId: string;
  /** The session to see the pane in, for commands and conditions about its windows. */
  readonly sessionName?: string;
  readonly commands: readonly (readonly string[])[];
  /** Formats that must all be true for the pane, checked together with the commands. */
  readonly require?: readonly string[];
  /** After these commands a missing pane proves nothing. */
  readonly removesPane?: boolean;
  /** Refuse this command once a newer ordered one ran on the pane, and the other way round. */
  readonly ordered: boolean;
  /** Runs again right before the command goes to tmux; it stops the command by throwing. */
  readonly authorize?: () => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly output?: Omit<WorkspaceTmuxAsyncRunOptions, "inventory" | "input">;
  /**
   * The commands type into the pane. Then a dead pane and one that takes no
   * input are refused, and what tmux
   * says once they have begun is no refusal: a hook can say the same afterwards.
   */
  readonly types?: boolean;
  /** Text for the commands, put in a tmux buffer first. tmux never parses it. */
  readonly buffer?: { readonly name: string; readonly text: string };
}

export interface SessionCommand {
  readonly sessionName: string;
  /** Only this session: a name can go to another one. */
  readonly sessionId?: string;
  readonly commands: readonly (readonly string[])[];
  readonly authorize?: () => void | Promise<void>;
  readonly signal?: AbortSignal;
}

/** tmux as the actions of one server use it: without blocking the daemon. */
export interface PaneTmux {
  /** The target of a session by its name, for a command. Refused when it isn't there. */
  sessionTarget(sessionName: string, signal?: AbortSignal): Promise<ExactTarget>;
  listPanes(sessionName: string, format: string, signal?: AbortSignal): Promise<string>;
  /** Rejects with {@link PaneCommandRefused} only when tmux said so. */
  run(command: PaneCommand): Promise<string>;
  /** The same, for a session as a whole. */
  runOnSession(command: SessionCommand): Promise<string>;
}

/** Commands as one argument of another command. */
export const tmuxCommandText = (commands: readonly (readonly string[])[]): string =>
  commands.map((command) => command.map(tmuxWord).join(" ")).join(" ; ");
/** Text for an argument that tmux expands as a format. It leaves `#[` alone, also after more `#`. */
export const tmuxArgumentText = (value: string): string =>
  value.replace(/#+(\[)?/gu, (run, style) => (style ? run : run + run));
/** A command for a pane that is gone still runs, with nothing in its formats. */
const PANE_STATE = "#{?pane_dead,dead,#{?pane_id,alive,gone}}";
/** The same, and why a living pane takes no input. */
const TYPING_STATE = `#{?pane_dead,dead,#{?pane_id,#{?${PANE_NO_INPUT_FORMAT},${PANE_NO_INPUT_FORMAT},alive},gone}}`;
/** One condition: older tmux versions take only two at a time. */
const all = (conditions: readonly string[]) =>
  conditions.reduceRight((rest, condition) => `#{&&:${condition},${rest}}`);

/**
 * Whether a failed client proves a refusal. Few messages do: the
 * client also passes on what a user's hook says, after the command itself ran.
 */
function provesRefusal(error: unknown, paneId: string | null): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as { code?: unknown; syscall?: unknown; stderr?: unknown };
  if (typeof failure.syscall === "string" && failure.syscall.startsWith("spawn")) return true;
  if (typeof failure.code !== "number" || typeof failure.stderr !== "string") return false;
  const message = failure.stderr.trimStart().split("\n", 1)[0]!.trimEnd();
  return (
    message === "command too long" ||
    message === "target pane has exited" ||
    message === `can't find pane: ${paneId}` ||
    message === `no such pane: ${paneId}` ||
    /^(?:no server running on |error connecting to )/u.test(message)
  );
}

export function createPaneTmux(options: {
  /** Not fenced: every command here carries its own check in one `if-shell`. */
  readonly run: (
    args: readonly string[],
    signal?: AbortSignal,
    options?: WorkspaceTmuxAsyncRunOptions,
  ) => Promise<string>;
  readonly server: NativeTmuxServerIdentity | null;
  /** The session a caller selected, when it did. */
  readonly session?: () => NativeOperationSessionGuard | null;
}): PaneTmux {
  const { server } = options;
  const numbers = new Map<string, number>();
  const serverChecks = server
    ? [`#{==:#{pid},${server.pid}}`, `#{==:#{start_time},${server.startTime}}`]
    : [];

  const send = async (
    target: string,
    paneId: string | null,
    command: string,
    session: NativeOperationSessionGuard | null,
    number: number | null,
    require: readonly string[],
    signal: AbortSignal | undefined,
    runOptions: WorkspaceTmuxAsyncRunOptions | undefined,
    { types = false, buffer }: Pick<PaneCommand, "types" | "buffer"> = {},
  ): Promise<string> => {
    const state = types ? TYPING_STATE : PANE_STATE;
    const checks = [
      ...serverChecks,
      ...(session
        ? [`#{==:#{session_id},${session.id}}`, `#{==:#{session_created},${session.created}}`]
        : []),
      ...(number === null ? [] : [risingNumberFormat(PANE_ORDER_OPTION, number)]),
      ...require,
      ...(types ? [`#{==:${state},alive}`] : []),
    ];
    // A read answers with whatever is on the pane, so a refusal must be unguessable.
    const refusal = randomBytes(8).toString("hex");
    const seen = `#{pid} #{start_time} #{session_id} #{session_created} ${state} #{${PANE_ORDER_OPTION}}`;
    const begun = `${randomBytes(8).toString("hex")}\n`;
    /** The output after the line that says that the commands began, or null without one. */
    const sinceBegun = (text: unknown): string | null => {
      const at = types && typeof text === "string" ? text.indexOf(begun) : -1;
      return at < 0 ? null : (text as string).slice(at + begun.length);
    };
    // A user's hook on the buffer or on display-message can print, or fail, by itself.
    const refusalIn = (text: unknown): string | undefined =>
      typeof text === "string"
        ? text.split("\n").find((line) => line.startsWith(`${refusal} `))
        : undefined;
    /** What the refusal says about the pane, its session and its server. */
    const refusedBy = (refused: string): PaneCommandRefused => {
      const [, pid, startTime, sessionId, created, pane, newest = ""] = refused.split(" ");
      if (server && (pid !== server.pid || startTime !== server.startTime))
        return new PaneCommandRefused("server-changed");
      if (session && (sessionId !== session.id || created !== session.created))
        return new PaneCommandRefused("session-changed");
      if (types && pane === "gone") return new PaneCommandRefused("not-delivered");
      if (types && pane === "dead") return new PaneCommandRefused("pane-dead");
      if (pane === "pane_in_mode" || pane === "pane_input_off") return new PaneCommandRefused(pane);
      if (!sessionId) return new PaneCommandRefused("session-missing");
      if (number === null) return new PaneCommandRefused("state-changed");
      return new PaneCommandRefused("out-of-order", { cause: { newest: Number(newest) || 0 } });
    };
    // Not display-message, so that a failing hook on it isn't taken for a failed send.
    const start = `list-panes -t ${paneId} -f '#{==:#{pane_id},${paneId}}' -F ${begun.trimEnd()}`;
    let output: string;
    try {
      signal?.throwIfAborted();
      // An async wrapper: the runner checks the socket before it starts, and throws.
      output = await options.run(
        [
          ...(buffer ? ["load-buffer", "-b", buffer.name, "-", ";"] : []),
          ...["if-shell", "-F", "-t", target, all(checks.length > 0 ? checks : ["1"])],
          types ? `${start} ; ${command}` : command,
          `display-message -p -t ${tmuxWord(target)} '${refusal} ${seen}'` +
            (buffer ? ` ; delete-buffer -b ${tmuxWord(buffer.name)}` : ""),
        ],
        signal,
        buffer ? { ...runOptions, input: buffer.text } : runOptions,
      );
    } catch (error) {
      const stdout = (error as { stdout?: unknown } | null)?.stdout;
      const after = sinceBegun(stdout);
      if (after !== null) throw Object.assign(error as object, { stdout: after });
      const refused = refusalIn(stdout);
      if (refused !== undefined) throw refusedBy(refused);
      if (signal?.aborted && error === signal.reason)
        throw new PaneCommandRefused("not-delivered", { cause: error });
      if (provesRefusal(error, paneId))
        throw new PaneCommandRefused("not-delivered", { cause: error });
      throw error;
    }
    const after = sinceBegun(output);
    if (after !== null) return after;
    const refused = refusalIn(output);
    if (refused === undefined) return output;
    throw refusedBy(refused);
  };

  const sessionTarget = async (name: string, signal?: AbortSignal): Promise<ExactTarget> => {
    try {
      return await exactTargetAsync((args) => options.run(args, signal), name);
    } catch (cause) {
      if (cause instanceof TmuxError && cause.code === "SESSION_NOT_FOUND")
        throw new PaneCommandRefused("session-missing", { cause });
      throw cause;
    }
  };
  /** A session to look in, by name so that a new name is noticed, unless only its id can say it. */
  const sessionAt = async (
    name: string,
    session: NativeOperationSessionGuard | null,
    signal?: AbortSignal,
  ): Promise<string> =>
    session && needsId(name) ? `${session.id}:` : await sessionTarget(name, signal);

  const nextNumber = (paneId: string): number => {
    const number = nextRisingNumber(numbers.get(paneId) ?? 0);
    if (numbers.size >= MAX_NUMBERED_PANES && !numbers.has(paneId)) numbers.clear();
    numbers.set(paneId, number);
    return number;
  };

  const runOnce = async (command: PaneCommand): Promise<string> => {
    const session = options.session?.() ?? null;
    const number = command.ordered ? nextNumber(command.paneId) : null;
    const sessionName = session?.name ?? command.sessionName;
    const target = sessionName
      ? `${await sessionAt(sessionName, session, command.signal)}.${command.paneId}`
      : command.paneId;
    const commands =
      number === null
        ? command.commands
        : [
            ["set-option", "-p", "-t", command.paneId, PANE_ORDER_OPTION, String(number)],
            ...command.commands,
          ];
    try {
      const asked = command.authorize?.();
      if (asked) await asked;
    } catch (cause) {
      throw new PaneCommandRefused("not-authorized", { cause });
    }
    return send(
      target,
      command.removesPane ? null : command.paneId,
      tmuxCommandText(commands),
      session,
      number,
      command.require ?? [],
      command.signal,
      command.output,
      command,
    );
  };

  return {
    sessionTarget,
    async listPanes(sessionName, format, signal) {
      const session = options.session?.() ?? null;
      const target = await sessionTarget(sessionName, signal);
      return send(
        session ? await sessionAt(session.name, session, signal) : target,
        null,
        tmuxCommandText([["list-panes", "-s", "-t", target, "-F", format]]),
        session,
        null,
        [],
        signal,
        { inventory: true },
      );
    },
    async run(command) {
      try {
        return await runOnce(command);
      } catch (error) {
        if (!(error instanceof PaneCommandRefused) || error.reason !== "out-of-order") throw error;
        // The clock went back since the pane's newest number: go on from there,
        // once. This repeats nothing, because tmux carried nothing out.
        const { newest } = error.cause as { newest: number };
        numbers.set(command.paneId, Math.max(numbers.get(command.paneId) ?? 0, newest));
        return runOnce(command);
      }
    },
    async runOnSession({ sessionName, sessionId, commands, authorize, signal }) {
      const session = options.session?.() ?? null;
      try {
        const asked = authorize?.();
        if (asked) await asked;
      } catch (cause) {
        throw new PaneCommandRefused("not-authorized", { cause });
      }
      // By id where possible: a rename changes the name on the way.
      const id = sessionId ?? session?.id;
      return send(
        id ? `${id}:` : await sessionTarget(sessionName, signal),
        null,
        tmuxCommandText(commands),
        session,
        null,
        // For a session that isn't there tmux runs the commands on nothing.
        [sessionId ? `#{==:#{session_id},${sessionId}}` : "#{!=:#{session_id},}"],
        signal,
        undefined,
      );
    },
  };
}
