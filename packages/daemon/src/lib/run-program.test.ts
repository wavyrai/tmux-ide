import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { runProgram } from "@tmux-ide/tmux-bridge";

// The rest is tested through the tmux entry that uses it: tmux-start.test.ts.
const shell = (script: string, options: Partial<Parameters<typeof runProgram>[2]> = {}) =>
  runProgram("/bin/sh", ["-c", script], { limitMs: 5_000, ...options });
/** Nothing else happens in this process for so long. */
const busy = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Node's own `timeout` calls these a success: "" for the first, "1" for the second.
it("never gives a late answer as an empty or a shorter one", async () => {
  const empty = shell("echo 1", { limitMs: 200 });
  setImmediate(() => busy(1_500));
  await expect(empty).rejects.toMatchObject({ stopped: "limit", killed: true });
  const short = shell("echo 1; sleep 2 & exit 0", { limitMs: 300 });
  await expect(short).rejects.toMatchObject({ stopped: "limit", killed: true, stdout: "1\n" });
});

it("gives what was printed, and fails as Node does", async () => {
  expect(await shell("cat; pwd", { input: "in ", cwd: "/" })).toBe("in /\n");
  const failed = shell("echo out; echo why >&2; exit 3");
  await expect(failed).rejects.toMatchObject({ code: 3, stdout: "out\n", stderr: "why\n" });
  await expect(failed).rejects.not.toHaveProperty("stopped");
  await expect(runProgram("/no/such", [], { limitMs: 100 })).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("has a largest output, also when its caller names none", async () => {
  const tooLarge = { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" };
  await expect(shell("head -c 2000000 /dev/zero")).rejects.toMatchObject(tooLarge);
  await expect(shell("echo 12345", { maxOutput: 4 })).rejects.toMatchObject(tooLarge);
});

it("stops on a signal, also one that came before", async () => {
  const stop = new AbortController();
  const asked = shell("sleep 30", { signal: stop.signal });
  stop.abort();
  await expect(asked).rejects.toMatchObject({ stopped: "cancelled" });
  await expect(shell("exit 0", { signal: stop.signal })).rejects.toMatchObject({
    stopped: "cancelled",
  });
});

// Both come before its end is seen.
it("names the first reason when it is cancelled just before its limit", async () => {
  const stop = new AbortController();
  const asked = shell("sleep 30", { limitMs: 200, signal: stop.signal });
  setImmediate(() => {
    stop.abort();
    busy(400);
  });
  await expect(asked).rejects.toMatchObject({ stopped: "cancelled" });
});

it("doesn't keep its process running until the limit", () => {
  const helper = new URL("../../../tmux-bridge/src/run-program.ts", import.meta.url).href;
  const script = `import { runProgram } from ${JSON.stringify(helper)};
    console.log(await runProgram("/bin/echo", ["done"], { limitMs: 60_000 }));`;
  const own = { encoding: "utf8", timeout: 20_000 } as const;
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], own)).toBe(
    "done\n\n",
  );
}, 30_000);
