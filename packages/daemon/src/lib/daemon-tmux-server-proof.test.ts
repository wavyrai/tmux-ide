import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDaemonTmuxServerProof } from "./daemon-tmux-server-proof.ts";
import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import { captureUnboundTmuxSelectorProof } from "./tmux-server-proof.ts";
import { captureUnixSocketIdentity } from "./unix-socket-authority.ts";

describe("which tmux server the daemon proves to a command", () => {
  let root: string;
  let socket: string;
  const listener = { close: async () => {} };
  beforeEach(async () => {
    root = realpathSync(mkdtempSync("/tmp/daemon-proof-"));
    socket = join(root, "s");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    listener.close = () => new Promise((resolve) => server.close(() => resolve()));
  });
  afterEach(async () => {
    await listener.close();
    rmSync(root, { recursive: true, force: true });
  });

  const answering = (pid: string) => ({
    identity: { pid, startTime: "100" },
    runAsync: vi.fn(async () => `${socket}|${pid}|100`),
  });
  const silent = (pid?: string) => ({
    identity: pid ? { pid, startTime: "100" } : undefined,
    runAsync: vi.fn(async (): Promise<string> => {
      throw new Error("no answer");
    }),
  });
  /** A daemon that already had a server, so its own authority is bound to that one. */
  const daemon = (first: ReturnType<typeof answering> | ReturnType<typeof silent>, seen = true) => {
    const authority = {
      executablePath: process.execPath,
      socketSelector: { kind: "path" as const, path: socket },
    };
    if (seen)
      createTmuxSocketFence(authority, process.execPath, {}).observe(
        captureUnixSocketIdentity(socket),
      );
    const state = { server: first };
    const ended = vi.fn(async () => true);
    const ask = vi.fn(async (): Promise<TmuxAnswer> => ({ answer: "no-server" }));
    const proof = createDaemonTmuxServerProof({
      authority,
      server: () => state.server,
      ended,
      ask,
    });
    return { state, ended, ask, proof, unbound: captureUnboundTmuxSelectorProof({ ...authority }) };
  };

  it("proves the server that it has now, not the first one", async () => {
    const own = daemon(answering("11"));
    const first = await own.proof();
    own.state.server = answering("22");
    const second = await own.proof();
    expect(first).toMatchObject({ kind: "live" });
    expect(second).toMatchObject({ kind: "live" });
    expect(second!.digest).not.toBe(first!.digest);
    expect(own.ask).not.toHaveBeenCalled();
  });

  it("reads one server twice, also when another one comes in between", async () => {
    const next = answering("22");
    const first = answering("11");
    const own = daemon(first);
    first.runAsync.mockImplementationOnce(async () => {
      own.state.server = next;
      return `${socket}|11|100`;
    });
    expect(await own.proof()).toMatchObject({ kind: "live" });
    expect(first.runAsync).toHaveBeenCalledTimes(2);
    expect(next.runAsync).not.toHaveBeenCalled();
  });

  it("says that no server is there once its own ended for certain", async () => {
    const own = daemon(silent("11"));
    expect(own.unbound).toMatchObject({ kind: "unbound-name" });
    expect(await own.proof()).toEqual(own.unbound);
  });

  // After a late start the daemon's own authority never saw a server (#1268).
  it.each([true, false])("proves nothing while its server's process is there: %s", async (seen) => {
    const own = daemon(silent("11"), seen);
    own.ended.mockResolvedValue(false);
    expect(await own.proof()).toBeNull();
  });

  it.each<TmuxAnswer>([
    { answer: "unknown", error: new TmuxError("time limit", "TMUX_UNAVAILABLE") },
    { answer: "output", output: "" },
  ])("proves nothing when its socket may have another server: $answer", async (answer) => {
    const own = daemon(silent("11"));
    own.ask.mockResolvedValue(answer);
    expect(await own.proof()).toBeNull();
  });

  it("asks nothing more before it had a server, and guesses nothing about one it doesn't know", async () => {
    const fresh = daemon(silent(), false);
    expect(await fresh.proof()).toEqual(fresh.unbound);
    const unknown = daemon(silent());
    expect(await unknown.proof()).toBeNull();
    for (const own of [fresh, unknown]) expect(own.ask).not.toHaveBeenCalled();
  });
});
