import { expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { runProgram } from "./run-program.ts";

// The panels run in Bun. On Node it is tested in the daemon package: run-program.test.ts.
const stoppedBy = (asked: Promise<string>) =>
  asked.then(
    () => "nothing",
    (error: { stopped?: string }) => error.stopped,
  );

it("says whether the limit or a signal stopped it", async () => {
  const sleep = (limitMs: number, signal?: AbortSignal) =>
    stoppedBy(runProgram("/bin/sleep", ["30"], { limitMs, signal }));
  expect(await sleep(200)).toBe("limit");
  const stop = new AbortController();
  const asked = sleep(5_000, stop.signal);
  stop.abort();
  expect(await asked).toBe("cancelled");
  expect(await sleep(5_000, stop.signal)).toBe("cancelled");
});

it("doesn't keep its process running until the limit", () => {
  const script = `import { runProgram } from ${JSON.stringify(import.meta.resolve("./run-program.ts"))};
    console.log(await runProgram("/bin/echo", ["done"], { limitMs: 60_000 }));`;
  const own = { encoding: "utf8", timeout: 20_000 } as const;
  expect(execFileSync(process.execPath, ["-e", script], own)).toBe("done\n\n");
}, 30_000);
