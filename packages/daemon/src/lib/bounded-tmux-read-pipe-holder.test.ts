import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { boundedTmuxRead, tmuxCallOf, TmuxReadStopped } from "./bounded-tmux-read.ts";

vi.mock("./bundled-tmux.ts", async (original) => ({
  ...(await original<typeof import("./bundled-tmux.ts")>()),
  withBundledTmuxResources: (executable: string, environment: NodeJS.ProcessEnv) => ({
    ...environment,
    RESOURCES: `of ${executable}`,
  }),
}));

const folder = mkdtempSync(join(tmpdir(), "bounded-tmux-read-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
/** A program in the place of tmux. */
function standIn(script: string): string {
  const path = join(folder, "tmux");
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return path;
}
const line = ["-S", "/tmp/private/one.sock", "-N", "-u", "list-sessions"];

const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

describe("bounded tmux read", () => {
  it("returns the output of a client that finishes in time", async () => {
    await expect(
      boundedTmuxRead(standIn("printf ready"), line, { env, timeoutMs: 5_000 }),
    ).resolves.toBe("ready");
  });

  it("rejects a failing client", async () => {
    await expect(
      boundedTmuxRead(standIn("exit 3"), line, { env, timeoutMs: 5_000 }),
    ).rejects.toThrow();
  });

  it("names its server once, and starts one only for a line without -N", async () => {
    const echo = standIn('echo "$*"');
    const read = (...given: string[]) => boundedTmuxRead(echo, given, { env });
    expect(await read(...line)).toBe("-S /tmp/private/one.sock -N -u list-sessions\n");
    expect(await read("-L", "own", "-N", "list-sessions")).toBe("-L own -N -u list-sessions\n");
    expect(await read("-S", "/s", "-f", "/dev/null", "new-session")).toBe(
      "-S /s -u -f /dev/null new-session\n",
    );
    expect(await read("-N", "list-sessions")).toBe("-L default -N -u list-sessions\n");
    expect(tmuxCallOf(["-S", "/s", "send-keys", "-N"])).toEqual({
      select: ["-S", "/s"],
      args: ["send-keys", "-N"],
      mayStartServer: true,
    });
  });

  it("gives its input, and what the client wrote before it failed", async () => {
    expect(await boundedTmuxRead(standIn("cat"), line, { env, input: "wörk" })).toBe("wörk");
    // Without input the client reads the end at once.
    expect(await boundedTmuxRead(standIn("cat"), line, { env, timeoutMs: 3_000 })).toBe("");
    const fails = standIn('echo out; echo "can\'t find pane" >&2; exit 3');
    await expect(boundedTmuxRead(fails, line, { env })).rejects.toMatchObject({
      code: 3,
      stdout: "out\n",
      stderr: "can't find pane\n",
    });
    await expect(
      boundedTmuxRead(standIn("echo 123456789"), line, { env, maxBuffer: 4 }),
    ).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    await expect(boundedTmuxRead(join(folder, "none"), line, { env })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps only the start of what a failed client wrote", async () => {
    const fails = standIn("printf '%05000d' 0; printf '%05000d' 0 >&2; exit 3");
    const failure = await boundedTmuxRead(fails, line, { env }).catch((error: unknown) => error);
    const { stdout, stderr } = failure as { stdout: string; stderr: string };
    expect([stdout.length, stderr.length]).toEqual([2_100, 4_096]);
  });

  it("gives our own tmux its terminal descriptions", async () => {
    const tmux = standIn('echo "$RESOURCES"');
    expect(await boundedTmuxRead(tmux, line, { env })).toBe(`of ${tmux}\n`);
  });

  it("doesn't start a client after it was cancelled", async () => {
    const marker = join(folder, "ran");
    const signal = AbortSignal.abort();
    const read = boundedTmuxRead(standIn(`touch '${marker}'`), line, { env, signal });
    const failure = await read.catch((error: unknown) => error);
    // "Stopped" means that nobody knows whether tmux did it. Here it surely didn't.
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TmuxReadStopped);
    expect(existsSync(marker)).toBe(false);
  });

  // #839: every daemon teardown stage that talks to tmux relies on this bound.
  it("keeps its deadline when a grandchild still holds the pipes after the child is killed", async () => {
    const started = performance.now();
    await expect(
      // The shell ignores TERM and leaves a sleeper holding stdout and stderr.
      boundedTmuxRead(standIn("trap '' TERM; sleep 30 & wait"), line, {
        env,
        timeoutMs: 100,
      }),
    ).rejects.toBeInstanceOf(TmuxReadStopped);
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 10_000);

  it("is bounded the same way when cancelled by its signal", async () => {
    const abort = new AbortController();
    const reading = boundedTmuxRead(standIn("trap '' TERM; sleep 30 & wait"), line, {
      env,
      timeoutMs: 60_000,
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 50);
    const started = performance.now();
    await expect(reading).rejects.toBeInstanceOf(TmuxReadStopped);
    expect(performance.now() - started).toBeLessThan(3_000);
  }, 10_000);
});
