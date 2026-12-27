import { randomBytes } from "node:crypto";
import type { NativeTmuxServerIdentity } from "./tmux-server-generation-runner.ts";
import type { NativeOperationSessionGuard } from "./native-operation-command.ts";
import type { WorkspaceTmuxAsyncRunOptions } from "./workspace-pane-creation.ts";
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
  readonly authorize?: () => void;
  readonly signal?: AbortSignal;
  readonly output?: Omit<WorkspaceTmuxAsyncRunOptions, "inventory">;
}

export interface SessionCommand {
  readonly sessionName: string;
  /** Only this session: a name can go to another one. */
  readonly sessionId?: string;
  readonly commands: readonly (readonly string[])[];
  readonly authorize?: () => void;
  readonly signal?: AbortSignal;
}

/** tmux as the actions of one server use it: without blocking the daemon. */
export interface PaneTmux {
  listPanes(sessionName: string, format: string, signal?: AbortSignal): Promise<string>;
  /** Rejects with {@link PaneCommandRefused} only when tmux said so. */
  run(command: PaneCommand): Promise<string>;
  /** The same, for a session as a whole. */
  runOnSession(command: SessionCommand): Promise<string>;
}

/** What tmux reads as one plain word; short, because a command has at most 16 KB. */
const WORD = /^(?:%[0-9]+|[A-Za-z0-9_@.:=/+-]+)$/u;
const quote = (word: string) => (WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
/** Commands as one argument of another command. */
export const tmuxCommandText = (commands: readonly (readonly string[])[]): string =>
  commands.map((command) => command.map(quote).join(" ")).join(" ; ");
/** Text for an argument that tmux expands as a format. It leaves `#[` alone, also after more `#`. */
export const tmuxArgumentText = (value: string): string =>
  value.replace(/#+(\[)?/gu, (run, style) => (style ? run : run + run));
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
  ): Promise<string> => {
    const checks = [
      ...serverChecks,
      ...(session
        ? [`#{==:#{session_id},${session.id}}`, `#{==:#{session_created},${session.created}}`]
        : []),
      ...(number === null ? [] : [risingNumberFormat(PANE_ORDER_OPTION, number)]),
      ...require,
    ];
    // A read answers with whatever is on the pane, so a refusal must be unguessable.
    const refusal = randomBytes(8).toString("hex");
    const seen = `#{pid} #{start_time} #{session_id} #{session_created} #{${PANE_ORDER_OPTION}}`;
    let output: string;
    try {
      signal?.throwIfAborted();
      // An async wrapper: the runner checks the socket before it starts, and throws.
      output = await options.run(
        [
          ...["if-shell", "-F", "-t", target, all(checks.length > 0 ? checks : ["1"]), command],
          `display-message -p -t ${quote(target)} '${refusal} ${seen}'`,
        ],
        signal,
        runOptions,
      );
    } catch (error) {
      if (signal?.aborted && error === signal.reason)
        throw new PaneCommandRefused("not-delivered", { cause: error });
      if (provesRefusal(error, paneId))
        throw new PaneCommandRefused("not-delivered", { cause: error });
      throw error;
    }
    if (!output.startsWith(`${refusal} `)) return output;
    const [, pid, startTime, sessionId, created, newest = ""] = output.trimEnd().split(" ");
    if (server && (pid !== server.pid || startTime !== server.startTime))
      throw new PaneCommandRefused("server-changed");
    if (session && (sessionId !== session.id || created !== session.created))
      throw new PaneCommandRefused("session-changed");
    if (!sessionId) throw new PaneCommandRefused("session-missing");
    if (number === null) throw new PaneCommandRefused("state-changed");
    throw new PaneCommandRefused("out-of-order", { cause: { newest: Number(newest) || 0 } });
  };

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
    const target = sessionName ? `=${sessionName}:.${command.paneId}` : command.paneId;
    const commands =
      number === null
        ? command.commands
        : [
            ["set-option", "-p", "-t", command.paneId, PANE_ORDER_OPTION, String(number)],
            ...command.commands,
          ];
    try {
      command.authorize?.();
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
    );
  };

  return {
    listPanes(sessionName, format, signal) {
      const session = options.session?.() ?? null;
      const target = `=${sessionName}`;
      return send(
        session ? `=${session.name}:` : `${target}:`,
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
        authorize?.();
      } catch (cause) {
        throw new PaneCommandRefused("not-authorized", { cause });
      }
      return send(
        // By id where possible: a rename changes the name on the way.
        `${sessionId ?? session?.id ?? `=${sessionName}`}:`,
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
