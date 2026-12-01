import { describe, expect, it } from "vitest";
import { AgentProcess, type SignalSender } from "./agent-process.js";

describe("AgentProcess stderr", () => {
  it("keeps a bounded tail of an agent that floods stderr without a newline", async () => {
    const agent = new AgentProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stderr.write('first line\\n'); process.stderr.write('e'.repeat(8 * 1024 * 1024), () => process.exit(1));",
        ],
        env: { PATH: process.env.PATH ?? "" },
      },
      process.cwd(),
    );
    expect(await agent.exited).toMatchObject({ kind: "exited", code: 1 });
    const tail = agent.stderrTail();
    expect(tail[0]).toBe("first line");
    expect(tail.join("\n").length).toBeLessThanOrEqual(4096);
  });
});

function recorder(): { send: SignalSender; sent: Array<[number, NodeJS.Signals]> } {
  const sent: Array<[number, NodeJS.Signals]> = [];
  return {
    sent,
    send: (target, signal) => {
      sent.push([target, signal]);
      process.kill(target, signal);
    },
  };
}

describe("AgentProcess group signals", () => {
  it("sends the group one SIGKILL when the leader exits, and never signals it again", async () => {
    const signals = recorder();
    const agent = new AgentProcess(
      { command: process.execPath, args: ["-e", "process.exit(0)"], env: {} },
      process.cwd(),
      signals.send,
    );
    const pid = agent.pid!;
    expect(await agent.exited).toMatchObject({ kind: "exited", code: 0 });
    expect(signals.sent).toEqual([[-pid, "SIGKILL"]]);
    agent.signalGroup("SIGTERM");
    agent.signalGroup("SIGKILL");
    expect(signals.sent).toEqual([[-pid, "SIGKILL"]]);
  });

  it("signals the group while the leader runs, then releases it at exit", async () => {
    const signals = recorder();
    const agent = new AgentProcess(
      { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: {} },
      process.cwd(),
      signals.send,
    );
    const pid = agent.pid!;
    agent.signalGroup("SIGKILL");
    expect(await agent.exited).toMatchObject({ kind: "exited", signal: "SIGKILL" });
    expect(signals.sent).toEqual([
      [-pid, "SIGKILL"],
      [-pid, "SIGKILL"],
    ]);
    agent.signalGroup("SIGKILL");
    expect(signals.sent).toHaveLength(2);
  });
});
