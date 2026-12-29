import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { TerminalCwdError, assertValidCwd } from "./terminal-cwd.ts";

describe("assertValidCwd", () => {
  it("accepts an existing directory", () => {
    expect(() => assertValidCwd(process.cwd())).not.toThrow();
  });

  it("throws TerminalCwdError(notFound) when the path does not exist", () => {
    const missing = path.join(os.tmpdir(), `tmux-ide-missing-${Date.now()}-${Math.random()}`);
    let caught: unknown;
    try {
      assertValidCwd(missing);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TerminalCwdError);
    const cwdErr = caught as TerminalCwdError;
    expect(cwdErr.reason).toBe("notFound");
    expect(cwdErr.cwd).toBe(missing);
  });

  it("throws TerminalCwdError(notDirectory) when the path is a file", () => {
    const tmpFile = path.join(os.tmpdir(), `tmux-ide-file-${Date.now()}-${Math.random()}`);
    fs.writeFileSync(tmpFile, "");
    try {
      let caught: unknown;
      try {
        assertValidCwd(tmpFile);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TerminalCwdError);
      const cwdErr = caught as TerminalCwdError;
      expect(cwdErr.reason).toBe("notDirectory");
      expect(cwdErr.cwd).toBe(tmpFile);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });

  it("throws TerminalCwdError(statFailed) when stat fails for non-ENOENT reasons", () => {
    const target = "/forbidden";
    const stub = (() => {
      const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    }) as unknown as (cwd: string) => fs.Stats;
    let caught: unknown;
    try {
      assertValidCwd(target, stub);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TerminalCwdError);
    const cwdErr = caught as TerminalCwdError;
    expect(cwdErr.reason).toBe("statFailed");
    expect(cwdErr.cwd).toBe(target);
    expect((cwdErr.cause as NodeJS.ErrnoException | undefined)?.code).toBe("EACCES");
  });
});
