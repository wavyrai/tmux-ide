import { describe, it, beforeEach, afterEach, vi, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setExecutor } from "@tmux-ide/tmux-bridge";
import { sessionRunsOrStop } from "./lib/tmux-session-start.ts";
import { stop } from "./stop.ts";
import { useOwnStateHome } from "../test-support/own-state-home.ts";

vi.mock("./lib/tmux-session-start.ts", () => ({ sessionRunsOrStop: vi.fn() }));
useOwnStateHome();

let mockExec;
let restoreExec;
let tmpDir;

beforeEach(() => {
  mockExec = vi.fn();
  vi.mocked(sessionRunsOrStop).mockReset().mockReturnValue(true);
  restoreExec = _setExecutor(mockExec);
  tmpDir = mkdtempSync(join(tmpdir(), "tmux-ide-stop-test-"));
});

afterEach(() => {
  restoreExec();
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeIdeYml(name) {
  writeFileSync(
    join(tmpDir, "ide.yml"),
    `name: ${name}\nrows:\n  - panes:\n      - title: Shell\n`,
  );
}

function makeExecError(stderr) {
  const err = new Error("Command failed");
  err.stderr = stderr;
  return err;
}

describe("stop", () => {
  it("calls stopSessionMonitor before killSession", async () => {
    writeIdeYml("my-app");
    const callLog = [];
    mockExec.mockImplementation((_cmd, args) => {
      callLog.push(args[0]);
      if (args[0] === "show-option") return "\n";
      return "";
    });

    const logged = [];
    const origLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));

    try {
      await stop(tmpDir);
      // show-option (stopSessionMonitor) should come before kill-session
      const showIdx = callLog.indexOf("show-option");
      const killIdx = callLog.indexOf("kill-session");
      expect(showIdx < killIdx).toBeTruthy();
    } finally {
      console.log = origLog;
    }
  });

  it("outputs JSON when --json is passed", async () => {
    writeIdeYml("test-proj");
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "show-option") return "\n";
      return "";
    });

    const logged = [];
    const origLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));

    try {
      await stop(tmpDir, { json: true });
      const output = JSON.parse(logged[0]);
      expect(output).toEqual({ stopped: "test-proj" });
    } finally {
      console.log = origLog;
    }
  });

  it("outputs human-readable message by default", async () => {
    writeIdeYml("my-app");
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "show-option") return "\n";
      return "";
    });

    const logged = [];
    const origLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));

    try {
      await stop(tmpDir);
      expect(logged[0].includes('Stopped session "my-app"')).toBeTruthy();
    } finally {
      console.log = origLog;
    }
  });

  it("changes nothing when the session doesn't run, or nobody knows", async () => {
    writeIdeYml("my-app");
    vi.mocked(sessionRunsOrStop).mockReturnValue(false);
    await expect(stop(tmpDir)).rejects.toThrow('No active session "my-app" found');
    vi.mocked(sessionRunsOrStop).mockImplementation(() => {
      throw new Error("Nobody knows");
    });
    await expect(stop(tmpDir)).rejects.toThrow("Nobody knows");
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("doesn't say that the session is gone when tmux stops answering halfway", async () => {
    writeIdeYml("my-app");
    vi.mocked(sessionRunsOrStop)
      .mockReturnValueOnce(true)
      .mockImplementationOnce(() => {
        throw new Error("Nobody knows");
      });
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "kill-session") throw makeExecError("no server running on /tmp/x");
      return "";
    });
    await expect(stop(tmpDir)).rejects.toThrow("Nobody knows");
  });

  it("throws IdeError when session not found", async () => {
    writeIdeYml("missing");
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "show-option") {
        throw makeExecError("can't find session: missing");
      }
      if (args[0] === "kill-session") {
        throw makeExecError("can't find session: missing");
      }
      return "";
    });

    await expect(stop(tmpDir)).rejects.toThrow("No active session");
  });

  it("falls back to dir basename when ide.yml has no name", async () => {
    // Write minimal YAML without a name field
    writeFileSync(join(tmpDir, "ide.yml"), "rows:\n  - panes:\n      - title: Shell\n");
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "show-option") return "\n";
      return "";
    });

    const logged = [];
    const origLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));

    try {
      await stop(tmpDir);
      // Session name should be the basename of the temp dir
      expect(logged[0].includes("Stopped session")).toBeTruthy();
    } finally {
      console.log = origLog;
    }
  });

  it("falls back to dir basename when no ide.yml exists", async () => {
    // No ide.yml written
    mockExec.mockImplementation((_cmd, args) => {
      if (args[0] === "show-option") return "\n";
      return "";
    });

    const logged = [];
    const origLog = console.log;
    console.log = (...a) => logged.push(a.join(" "));

    try {
      await stop(tmpDir);
      expect(logged[0].includes("Stopped session")).toBeTruthy();
    } finally {
      console.log = origLog;
    }
  });
});
