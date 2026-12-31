import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { endTestServer, testServer } from "../../test-support/end-server.ts";
import { processGone } from "./process-identity.ts";

/** A process that runs, once it has printed. */
async function running(script: string) {
  const child = spawn("/bin/sh", ["-c", `${script}\necho up; while :; do sleep 0.1; done`]);
  await once(child.stdout, "data");
  return { child, server: testServer(child.pid!) };
}

it.each([
  ["runs", "", false],
  ["is paused", "", true],
  ["ignores the first request", "trap '' TERM", false],
])(
  "ends a server that %s, and waits for it",
  async (_state, script, paused) => {
    const { child, server } = await running(script);
    if (paused) child.kill("SIGSTOP");
    await endTestServer(server);
    expect(processGone(server.pid, server.start)).toBe(true);
    // A second time there is nothing to do.
    await endTestServer(server);
  },
  20_000,
);

it("leaves another process with the same number alone", async () => {
  const { child, server } = await running("");
  await endTestServer({ ...server, start: "Thu Jan  1 00:00:00 1970" });
  expect(processGone(server.pid, server.start)).toBe(false);
  child.kill("SIGKILL");
  await once(child, "exit");
  expect(() => testServer(child.pid!)).toThrow("No tmux server runs");
});
