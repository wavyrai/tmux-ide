import { describe, expect, it } from "vitest";
import { AgentProcess } from "./agent-process.js";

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
