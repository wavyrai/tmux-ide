import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MirrorControlChannel } from "./control-channel.ts";
import { SILENCE_MAX_COMMANDS, SilenceGuard } from "./silence-guard.ts";

describe("a channel that hears nothing from tmux", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function channel() {
    const state = { bytes: 0, unanswered: 0 };
    const own: (() => void)[] = [];
    const ask = vi.fn((answered: () => void) => {
      own.push(answered);
      state.unanswered += 1;
      guard.commandWritten();
    });
    const guard = new SilenceGuard({
      session: "alpha",
      receivedBytes: () => state.bytes,
      unanswered: () => state.unanswered,
      ask,
    });
    return {
      guard,
      ask,
      state,
      command() {
        state.unanswered += 1;
        guard.commandWritten();
      },
      answer() {
        state.bytes += 10;
        state.unanswered = 0;
        for (const answered of own.splice(0)) answered();
      },
      /** The oldest of the guard's own commands, and nothing else. */
      answerOne() {
        state.bytes += 10;
        state.unanswered -= 1;
        own.shift()!();
      },
      output() {
        state.bytes += 100;
      },
    };
  }

  it("asks once after 1 s without an answer, and stops when the answer comes", () => {
    const { command, answer, ask } = channel();
    command();
    vi.advanceTimersByTime(999);
    expect(ask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ask).toHaveBeenCalledOnce();
    answer();
    vi.advanceTimersByTime(120_000);
    expect(ask).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing, and keeps no timer, when every command is answered", () => {
    const { output, command, answer, ask } = channel();
    output();
    expect(vi.getTimerCount()).toBe(0);
    command();
    answer();
    vi.advanceTimersByTime(2_000);
    expect(ask).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits while anything still arrives, with one timer", () => {
    const { output, command, ask } = channel();
    command();
    for (let tick = 0; tick < 100; tick++) {
      vi.advanceTimersByTime(300);
      output();
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks ever more slowly, and not for ever, while tmux hangs", () => {
    const { command, answer, ask } = channel();
    const at: number[] = [];
    const send = ask.getMockImplementation()!;
    ask.mockImplementation((answered) => {
      at.push(Date.now() - start);
      send(answered);
    });
    const start = Date.now();
    command();
    vi.advanceTimersByTime(3_600_000);
    expect(at).toEqual([1_000, 3_000, 7_000, 15_000, 31_000]);
    expect(at).toHaveLength(SILENCE_MAX_COMMANDS);
    expect(vi.getTimerCount()).toBe(0);
    answer();
    command();
    vi.advanceTimersByTime(1_000);
    expect(ask).toHaveBeenCalledTimes(SILENCE_MAX_COMMANDS + 1);
  });

  it("does not keep itself going when each answer comes late", () => {
    const { command, answerOne, state, ask } = channel();
    command();
    vi.advanceTimersByTime(3_000);
    expect(ask).toHaveBeenCalledTimes(2);
    // The command itself is answered; then one own command every 5 s.
    state.unanswered -= 1;
    while (state.unanswered > 0) {
      vi.advanceTimersByTime(5_000);
      answerOne();
      expect(ask.mock.calls.length).toBeLessThanOrEqual(SILENCE_MAX_COMMANDS);
    }
    vi.advanceTimersByTime(3_600_000);
    expect(ask.mock.calls.length).toBeLessThanOrEqual(SILENCE_MAX_COMMANDS);
    expect(vi.getTimerCount()).toBe(0);
    command();
    vi.advanceTimersByTime(1_000);
    expect(state.unanswered).toBe(2);
  });

  it("does nothing once stopped", () => {
    const { guard, command, output, ask } = channel();
    command();
    guard.stop();
    output();
    command();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(ask).not.toHaveBeenCalled();
  });
});

/** Reads commands; from "stick" on it keeps everything until one more comes. */
const FAKE_TMUX = `#!${process.execPath}
const fs = require("node:fs"); let n = 0; let kept = null;
const say = (text) => { if (kept === null) process.stdout.write(text); else kept += text; };
const answer = (line) => { n += 1; say("%begin 1 " + n + " 1\\n" + line + "\\n%end 1 " + n + " 1\\n"); };
process.stdout.write("%begin 1 0 0\\n%end 1 0 0\\n");
let rest = "";
process.stdin.on("data", (data) => {
  rest += data; const lines = rest.split("\\n"); rest = lines.pop();
  for (const line of lines) {
    fs.appendFileSync(process.env.FAKE_TMUX_LOG, line + "\\n");
    if (line === "detach-client") process.exit(0);
    if (line === "stick") { kept = ""; answer(line); say("%pause %1\\n"); continue; }
    if (kept !== null && line !== "before") { const text = kept; kept = null; process.stdout.write(text); }
    answer(line);
  }
});`;

describe("a tmux that keeps its pause to itself", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tmux-ide-silent-"));
    writeFileSync(join(root, "tmux"), FAKE_TMUX);
    chmodSync(join(root, "tmux"), 0o755);
    vi.stubEnv("FAKE_TMUX_LOG", join(root, "log"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("tells the pause by itself, with every answer in order and no key sent twice", async () => {
    const notices: string[] = [];
    const io = new MirrorControlChannel({
      session: "a",
      executable: join(root, "tmux"),
      handlers: {
        onOutput: () => {},
        onNotify: (name, rest) => void notices.push(`${name} ${rest}`.trim()),
        onExit: () => {},
      },
    });
    await io.start();
    const answers: string[] = [];
    for (const command of ["send-keys -l x", "stick", "before"])
      io.commandInline(command, (reply) => void answers.push(...reply.lines));
    await vi.waitFor(() => expect(notices).toContain("pause %1"), { timeout: 4_000 });
    await vi.waitFor(() => expect(io.pendingCount).toBe(0));
    expect(answers).toEqual(["send-keys -l x", "stick", "before"]);
    await io.dispose();
    expect(readFileSync(join(root, "log"), "utf8").trimEnd().split("\n")).toEqual([
      "send-keys -l x",
      "stick",
      "before",
      "display-message -p ''",
      "detach-client",
    ]);
  });
});
