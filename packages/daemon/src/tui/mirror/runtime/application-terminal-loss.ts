type ExitTimer = { unref?(): unknown };

/** What the host's end leaves time for: the shutdown first, then a natural exit. */
export const TERMINAL_LOSS_EXIT_GRACE_MS = 500;

interface TerminalStream {
  readonly isTTY?: boolean;
  on(event: "end" | "close" | "error", listener: () => void): unknown;
}

export interface TerminalLossOptions {
  /** The application's one shutdown; undefined before it has an owner. */
  readonly shutdown?: () => Promise<unknown> | undefined;
  readonly input?: TerminalStream;
  readonly outputs?: readonly TerminalStream[];
  readonly exit?: (code: number) => void;
  readonly setTimer?: (callback: () => void, delayMs: number) => ExitTimer;
}

/**
 * Ends the application with its terminal. A closed terminal does not always
 * send a signal (the program may not lead its session), but its input always
 * ends. Input that is merely silent, a stopped program and one in the
 * background never report an end, so nothing is polled or timed.
 *
 * The listeners stay for the life of the process: a write that fails after the
 * terminal went must not become an uncaught error halfway through the shutdown.
 */
export function watchTerminalLoss(options: TerminalLossOptions): {
  /** The renderer was destroyed, by a quit, a failure or a signal. */
  rendererDestroyed(): void;
} {
  const input = options.input ?? process.stdin;
  const outputs = options.outputs ?? [process.stdout, process.stderr];
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const setTimer: NonNullable<TerminalLossOptions["setTimer"]> = options.setTimer ?? setTimeout;
  let terminalGone = false;
  let exiting = false;

  // The event loop may never empty by itself after a signal destroyed the
  // renderer first: Bun 1.3 then spins in it for good.
  const exitSoon = () => {
    if (exiting) return;
    exiting = true;
    setTimer(() => exit(0), TERMINAL_LOSS_EXIT_GRACE_MS).unref?.();
  };
  const shutdown = () => {
    let settled: Promise<unknown> | undefined;
    try {
      settled = options.shutdown?.();
    } catch {
      settled = undefined;
    }
    void Promise.resolve(settled).then(
      (report) => {
        if (terminalGone || endedByHost(report)) exitSoon();
      },
      () => {
        if (terminalGone) exitSoon();
      },
    );
  };
  const lost = () => {
    if (terminalGone) return;
    terminalGone = true;
    shutdown();
  };

  // Input that is a file or a pipe ends without any terminal being gone.
  if (input.isTTY) {
    input.on("end", lost);
    input.on("close", lost);
    input.on("error", lost);
  }
  for (const output of outputs) if (output.isTTY) output.on("error", lost);

  return { rendererDestroyed: shutdown };
}

/** An ordinary quit keeps its own way out; only the host's end is forced. */
function endedByHost(report: unknown): boolean {
  return (
    typeof report === "object" && report !== null && "reason" in report && report.reason === "host"
  );
}
