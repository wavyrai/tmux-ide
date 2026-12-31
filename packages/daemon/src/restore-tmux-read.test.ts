import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askTmux, changeTmux, TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { savedSessions } from "./restore-marks.ts";
import {
  endHoldSession,
  HOLD_SESSION,
  onServer,
  restoreOnServer,
  restoreWithoutConfig,
} from "./restore-server.ts";
import {
  changeForRestore,
  readForRestore,
  serverStarted,
  startForRestore,
  TMUX_ANSWER_MS,
} from "./restore-tmux-read.ts";
import { createUpgradeIo } from "./tmux-upgrade/io.ts";
import type { RestoreOutcome } from "./restore.ts";
import type { FleetSnapshot } from "./tui/chrome/snapshot.ts";

vi.mock("@tmux-ide/tmux-bridge", async (original) => {
  const bridge = await original<typeof import("@tmux-ide/tmux-bridge")>();
  return {
    ...bridge,
    askTmux: vi.fn(bridge.askTmux),
    changeTmux: vi.fn(bridge.changeTmux),
  };
});

const snapshot: FleetSnapshot = { version: 1, savedAt: "2026-11-10T09:00:00.000Z", sessions: [] };

let dir = "";
let socket = "";
beforeEach(() => {
  dir = mkdtempSync("/tmp/restore-read-");
  // Its own name: the real lsof is asked who has it, and others can have an "s".
  socket = join(dir, `s${dir.slice(-6)}`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `work` on a program in the place of tmux that says this and fails: the last one again and again. */
async function withTmux<T>(says: string[], work: () => T | Promise<T>): Promise<T> {
  says.forEach((words, index) => writeFileSync(join(dir, `say${index + 1}`), `${words}\n`));
  const program = join(dir, "tmux");
  const script = `#!/bin/sh
cd '${dir}'
echo "$*" >> calls
n=$(($(wc -l < calls)))
[ -f "say$n" ] || n=${says.length}
cat "say$n" >&2
exit 1
`;
  writeFileSync(program, script, { mode: 0o755 });
  writeFileSync(join(dir, "calls"), "");
  return onServer(program, socket, async () => work());
}
const calls = () => readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
const ask = () => readForRestore(["list-sessions"]);

it("has nothing when there is no server, or not the session it asks for", async () => {
  for (const words of [
    `error connecting to ${socket} (No such file or directory)`,
    "can't find session: $3",
    "unknown variable: TMUX_IDE_RESTORE_START",
  ])
    expect(await withTmux([words], ask), words).toBe("");
});

it("asks again when the server ended during the question", async () => {
  const gone = `error connecting to ${socket} (No such file or directory)`;
  expect(await withTmux(["server exited unexpectedly", gone], ask)).toBe("");
  expect(calls()).toHaveLength(2);
});

it("stops on every other error, with tmux's words", async () => {
  const refused = `error connecting to ${socket} (Permission denied)`;
  await expect(withTmux([refused], ask)).rejects.toMatchObject({
    code: "TMUX_UNKNOWN",
    message: expect.stringMatching(/^Restore stopped: [^]*Permission denied/u),
  });
});

it("asks the server around the command only with -N", async () => {
  const old = `#!/bin/sh\necho "$*" >> '${dir}/calls'\necho "tmux: unknown option -- N" >&2\nexit 1\n`;
  writeFileSync(join(dir, "old"), old, { mode: 0o755 });
  vi.stubEnv("TMUX_IDE_TMUX_BIN", join(dir, "old"));
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(ask).toThrow(/needs tmux 3\.7 or newer/u);
  const asked = calls().filter((line) => line.includes("list-sessions"));
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(" -N -u list-sessions");
});

it("tells the question whether the server it started last has ended", async () => {
  const ended = () => vi.mocked(askTmux).mock.lastCall![3]!.serverEnded!();
  const answer = { answer: "no-server" } as const;
  vi.mocked(askTmux).mockReturnValue(answer);
  onTestFinished(() => void vi.mocked(askTmux).mockReset());
  await withTmux([""], async () => {
    const server = spawn("/bin/sleep", ["60"]);
    serverStarted(server.pid!);
    ask();
    expect(ended()).toBe(false);
    server.kill("SIGKILL");
    await once(server, "exit");
    expect(ended()).toBe(true);
    // A new one runs: that the earlier one ended says nothing any more.
    serverStarted(process.pid);
    ask();
    expect(ended()).toBe(false);
    // Nor when the new one didn't say its pid; a tmux before 3.2 gives NaN.
    for (const pid of [0, NaN]) {
      serverStarted(server.pid!);
      serverStarted(pid);
      ask();
      expect(ended(), String(pid)).toBe(false);
    }
  });
});

it("knows nothing about a server on another socket", async () => {
  const ended = () => vi.mocked(askTmux).mock.lastCall![3]!.serverEnded!();
  vi.mocked(askTmux).mockReturnValue({ answer: "no-server" });
  onTestFinished(() => void vi.mocked(askTmux).mockReset());
  const gone = spawn("/usr/bin/true");
  await once(gone, "exit");
  const on = (path: string, work: () => void) => onServer("tmux", path, async () => work());
  await on(socket, () => {
    serverStarted(gone.pid!);
    ask();
    expect(ended()).toBe(true);
  });
  await on(join(dir, "other"), () => {
    ask();
    expect(ended()).toBe(false);
  });
  // The upgrade asks for the panes after a restore, and knows it from there.
  const io = (path: string) =>
    createUpgradeIo({ target: { socketPath: path }, cliEntry: "", json: true });
  for (const [path, before, known] of [
    [socket, false, true],
    [join(dir, "other"), false, false],
    [join(dir, "other"), true, true],
  ] as const) {
    expect(() => io(path).listPanes("tmux", path, { serverEnded: before })).toThrow("No tmux");
    expect(ended(), `${path} ${before}`).toBe(known);
  }
});

it("remembers the server of a restore that was killed, where the start fails", async () => {
  const server = spawn("/bin/sleep", ["60"]);
  onTestFinished(() => void server.kill("SIGKILL"));
  const program = join(dir, "tmux");
  const answers = `case "$*" in
  *new-session*) echo "duplicate session: ${HOLD_SESSION}" >&2; exit 1;;
  *list-sessions*) echo ${HOLD_SESSION};;
  *display-message*) echo ${server.pid};;
esac`;
  writeFileSync(program, `#!/bin/sh\n${answers}\n`, { mode: 0o755 });
  const ended = () => vi.mocked(askTmux).mock.lastCall![3]!.serverEnded!();
  await onServer(program, socket, () =>
    restoreOnServer(
      snapshot,
      async () => {
        ask();
        expect(ended()).toBe(false);
        server.kill("SIGKILL");
        await once(server, "exit");
        expect(ended()).toBe(true);
        return {} as RestoreOutcome;
      },
      { userConfig: true },
    ),
  );
});

it("names the limit that was reached, also when it isn't restore's own", async () => {
  const late = new TmuxError("tmux display-message did not answer within 5 s", "TMUX_TIMEOUT");
  vi.mocked(askTmux).mockReturnValueOnce({ answer: "unknown", error: late });
  await expect(withTmux([""], ask)).rejects.toThrow(/within 5 s$/u);
  expect(vi.mocked(askTmux).mock.lastCall![3]).toMatchObject({ limitMs: TMUX_ANSWER_MS });
});

it("gives the end of the hidden session a limit as well", async () => {
  vi.mocked(changeTmux).mockReturnValueOnce("");
  await withTmux([""], endHoldSession);
  expect(vi.mocked(changeTmux).mock.lastCall![2]).toMatchObject({ limitMs: TMUX_ANSWER_MS });
});

const GONE = "error connecting to it (No such file or directory)";
/** A tmux that notes its calls, without the server's name. */
function noted(answers: string): string {
  const program = join(dir, "tmux");
  writeFileSync(
    program,
    `#!/bin/sh\nshift 2\necho "$*|$COLORTERM/$NO_COLOR/$MARK" >> '${dir}/calls'\n${answers}\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "calls"), "");
  return program;
}
const late = () =>
  vi.mocked(changeTmux).mockImplementationOnce(() => {
    throw new TmuxError("tmux new-window did not answer within 10 s", "TMUX_TIMEOUT");
  });

it("changes with -N, and starts a server only after tmux said that there is none", async () => {
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("COLORTERM", undefined);
  onTestFinished(() => void vi.unstubAllEnvs());
  const start = () => startForRestore(["new-session"], { MARK: "me" });
  await onServer(noted(""), socket, async () => {
    changeForRestore(["rename-window"]);
    start();
  });
  // In colours, whatever the terminal of the restore says: a new server keeps these.
  expect(calls()).toEqual([
    "-N -u rename-window|truecolor//",
    "-N -u list-sessions|/1/",
    "-N -u new-session|truecolor//me",
  ]);
  const none = noted(`case "$*" in *list-sessions*) echo "${GONE}" >&2; exit 1;; esac`);
  await onServer(none, socket, async () => start());
  expect(calls().at(-1)).toBe("-u new-session|truecolor//me");
  const silent = noted(`echo "error connecting to it (Permission denied)" >&2; exit 1`);
  await expect(onServer(silent, socket, async () => start())).rejects.toThrow(
    /^Restore stopped: tmux doesn't say whether a server runs/u,
  );
  expect(calls()).toHaveLength(1);
});

it("changes a server of a tmux from before -N too, and asks it for that once", async () => {
  const old = noted(`[ "$1" = -N ] && { echo "tmux: unknown option -- N" >&2; exit 1; }\necho %1`);
  await onServer(old, socket, async () => {
    for (const command of ["split-window", "select-pane"])
      expect(changeForRestore([command])).toBe("%1\n");
  });
  expect(calls().filter((line) => /window|pane/u.test(line))).toEqual([
    "-N -u split-window|truecolor//",
    "-u split-window|truecolor//",
    "-u select-pane|truecolor//",
  ]);
});

it("doesn't change the server around the command without -N", () => {
  const old = `#!/bin/sh\necho "$*" >> '${dir}/calls'\necho "tmux: unknown option -- N" >&2\nexit 1\n`;
  writeFileSync(join(dir, "old"), old, { mode: 0o755 });
  vi.stubEnv("TMUX_IDE_TMUX_BIN", join(dir, "old"));
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(() => changeForRestore(["split-window"])).toThrow(/needs tmux 3\.7 or newer/u);
  const changed = calls().filter((line) => line.includes("split-window"));
  expect(changed).toHaveLength(1);
  expect(changed[0]).toContain(" -N -u split-window");
});

it("stops at every step of a start without an answer, and does nothing after it", async () => {
  const program = noted(`case "$*" in
  *new-session*) echo "$TMUX_IDE_RESTORE_START" > '${dir}/nonce'; echo 1;;
  *show-environment*) echo "TMUX_IDE_RESTORE_START=$(cat '${dir}/nonce')";;
  *list-sessions*) echo ${HOLD_SESSION};;
  *kill-server*) [ ! -e '${dir}/ended' ] || exit 1; : > '${dir}/ended';;
esac`);
  const { changeTmux: real } =
    await vi.importActual<typeof import("@tmux-ide/tmux-bridge")>("@tmux-ide/tmux-bridge");
  let steps: string[] = [];
  const run = async (lateAt: number) => {
    steps = [];
    rmSync(join(dir, "ended"), { force: true });
    vi.mocked(changeTmux).mockImplementation((server, args, options) => {
      steps.push(args.find((arg) => /^[a-z]+-/u.test(arg))!);
      if (steps.length === lateAt) throw new TmuxError("tmux x did not answer", "TMUX_TIMEOUT");
      return real(server, args, options);
    });
    await onServer(program, socket, () =>
      restoreWithoutConfig(snapshot, async () => ({}) as RestoreOutcome),
    );
  };
  onTestFinished(() => void vi.mocked(changeTmux).mockReset().mockImplementation(real));
  await run(0);
  const all = [...steps];
  expect(all).toEqual([
    ...["start-server", "kill-server", "kill-server", "new-session"],
    ...["set-environment", "kill-session"],
  ]);
  for (let step = 1; step <= all.length; step += 1) {
    await expect(run(step), all[step - 1]).rejects.toMatchObject({ code: "TMUX_UNKNOWN" });
    expect(steps).toEqual(all.slice(0, step));
  }
});

it("stops at a change without an answer, does nothing after it, and leaves the hidden session", async () => {
  await onServer(noted("echo 1"), socket, async () => {
    const restore = async () => {
      late();
      changeForRestore(["new-window"]);
      return {} as RestoreOutcome;
    };
    await expect(restoreOnServer(snapshot, restore, { userConfig: true })).rejects.toMatchObject({
      code: "TMUX_UNKNOWN",
      message:
        "Restore stopped: tmux new-window did not answer within 10 s. Nobody knows whether tmux still does this step.",
    });
  });
  expect(calls().at(-1)).toMatch(/show-environment/u);
  expect(calls().join("\n")).not.toMatch(/kill-session/u);
});

it("never ends a server, or calls its sessions gone, when it can't read them", async () => {
  const words = ["server version is too old for client"];
  await expect(withTmux(words, () => savedSessions(snapshot))).rejects.toThrow(/Restore stopped/u);
  const restore = () => Promise.reject(new Error("not reached"));
  await expect(withTmux(words, () => restoreWithoutConfig(snapshot, restore))).rejects.toThrow(
    /Restore stopped/u,
  );
  expect(calls().join("\n")).not.toMatch(/kill-server|new-session/u);
});

it("names what is wrong with the config on a tmux that can't say its pid without a session", async () => {
  const program = join(dir, "tmux");
  const answers = `case "$*" in
  *show-options*) echo "destroy-unattached on"; echo "no current target" >&2; exit 1;;
  *new-session*) echo ${process.pid};;
  *list-sessions*) echo api;;
esac`;
  writeFileSync(program, `#!/bin/sh\n${answers}\n`, { mode: 0o755 });
  const { note } = await onServer(program, socket, () =>
    restoreWithoutConfig(snapshot, async () => ({}) as RestoreOutcome),
  );
  expect(note).toContain("destroy-unattached is on");
});

it("forgets that an earlier server ended once it starts one to look for faults", async () => {
  const gone = spawn("/usr/bin/true");
  await once(gone, "exit");
  const program = join(dir, "tmux");
  const answers = `case "$*" in
  *show-options*) echo "no current target" >&2; exit 1;;
  *kill-server*) exit 1;;
  *new-session*) echo ${process.pid};;
esac`;
  writeFileSync(program, `#!/bin/sh\n${answers}\n`, { mode: 0o755 });
  const ended: boolean[] = [];
  vi.mocked(askTmux).mockImplementation((_server, _args, _probe, options) => {
    ended.push(options!.serverEnded!());
    return { answer: "no-server" };
  });
  onTestFinished(() => void vi.mocked(askTmux).mockReset());
  await onServer(program, socket, async () => {
    serverStarted(gone.pid!);
    ask();
    expect(ended).toEqual([true]);
    await restoreWithoutConfig(snapshot, async () => ({}) as RestoreOutcome);
  });
  // The question before the start is still about the earlier one.
  expect(ended[1]).toBe(true);
  expect(ended.length).toBeGreaterThan(2);
  expect(ended.slice(2)).not.toContain(true);
});
