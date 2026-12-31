import * as fs from "node:fs";

export type TerminalCwdErrorReason = "notFound" | "notDirectory" | "statFailed";

/**
 * Typed error thrown when a requested terminal cwd cannot be used to
 * open a terminal. Carries the offending cwd and a discriminator so the
 * action can answer with a structured error.
 */
export class TerminalCwdError extends Error {
  readonly cwd: string;
  readonly reason: TerminalCwdErrorReason;

  constructor(args: { cwd: string; reason: TerminalCwdErrorReason; cause?: unknown }) {
    const message = TerminalCwdError.formatMessage(args.cwd, args.reason);
    super(message, args.cause !== undefined ? { cause: args.cause } : undefined);
    this.name = "TerminalCwdError";
    this.cwd = args.cwd;
    this.reason = args.reason;
  }

  private static formatMessage(cwd: string, reason: TerminalCwdErrorReason): string {
    switch (reason) {
      case "notFound":
        return `cwd does not exist: ${cwd}`;
      case "notDirectory":
        return `cwd is not a directory: ${cwd}`;
      case "statFailed":
        return `cwd stat failed: ${cwd}`;
    }
  }
}

/**
 * Validate that the supplied cwd exists and is a directory. Throws a
 * {@link TerminalCwdError} with a typed reason on any failure so the
 * caller can answer with a structured error instead of checking errno
 * strings.
 */
export function assertValidCwd(
  cwd: string,
  statCwd: (cwd: string) => fs.Stats = fs.statSync,
): void {
  let stats: fs.Stats;
  try {
    stats = statCwd(cwd);
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException | undefined)?.code;
    if (errno === "ENOENT") {
      throw new TerminalCwdError({ cwd, reason: "notFound", cause: err });
    }
    throw new TerminalCwdError({ cwd, reason: "statFailed", cause: err });
  }
  if (!stats.isDirectory()) {
    throw new TerminalCwdError({ cwd, reason: "notDirectory" });
  }
}
