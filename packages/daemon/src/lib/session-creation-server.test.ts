import { describe, expect, it, vi } from "vitest";
import { classifyTmuxError, TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { createSessionCreationServer, TmuxNotAnsweringError } from "./session-creation-server.ts";

const named = { executablePath: "/fixture/tmux", socketSelector: { kind: "name", name: "x" } };
const atPath = { executablePath: "/fixture/tmux", socketSelector: { kind: "path", path: "/x" } };
type Authority = Parameters<typeof createSessionCreationServer>[0];

function rig(authority: object = named) {
  const state = { alive: true, waits: 0, other: false as boolean | null };
  const answer = vi.fn((_args: readonly string[]) => "");
  const fresh = vi.fn((_args: readonly string[]) => "");
  const isOther = vi.fn(async () => state.other);
  const ask = vi.fn(async (): Promise<TmuxAnswer> => ({ answer: "no-server" }));
  const made = vi.fn((_options: { readonly mayStartServer: boolean }) => fresh);
  const server = createSessionCreationServer(authority as Authority, {
    alive: () => state.alive,
    isOther,
    delay: async () => void (state.waits += 1),
    ask,
    fresh: made,
  });
  const use = () => server.use({ identity: { pid: "7", startTime: "1" }, run: answer });
  return { state, answer, ask, made, fresh, isOther, server, use };
}

describe("where a new session goes (#1089)", () => {
  it("goes to whatever the daemon's socket has while it knows no server", async () => {
    const r = rig();
    expect(await r.server.runner()).toBe(r.fresh);
  });

  it("may start a server only where certainly none runs (#1241)", async () => {
    for (const own of [false, true]) {
      const r = rig();
      if (own) r.use();
      r.state.alive = false;
      await r.server.runner();
      expect(r.made).toHaveBeenLastCalledWith({ mayStartServer: true });
      r.ask.mockResolvedValue({ answer: "output", output: "" });
      await r.server.runner();
      expect(r.made).toHaveBeenLastCalledWith({ mayStartServer: false });
      const error = new TmuxError("process 42 still has that socket.\nmore", "TMUX_UNAVAILABLE");
      r.ask.mockResolvedValue({ answer: "unknown", error });
      const refused = r.server.runner();
      await expect(refused).rejects.toBeInstanceOf(TmuxNotAnsweringError);
      await expect(refused).rejects.toThrow(
        "tmux does not answer, so nothing was started: process 42 still has that socket. Your sessions can still be there.",
      );
      expect(r.made).toHaveBeenCalledTimes(2);
    }
  });

  it.each([
    ["spawnSync tmux ETIMEDOUT", "started: spawnSync tmux ETIMEDOUT. Your sessions can"],
    [classifyTmuxError(new Error("odd")).message, "started. Your sessions can"],
    [classifyTmuxError(new Error("no server running on /x")).message, "started. Your sessions can"],
  ])("gives the reason %s as a sentence of its own, or not at all", (why, said) => {
    const { message } = new TmuxNotAnsweringError(new Error(why));
    expect(message).toContain(`tmux does not answer, so nothing was ${said}`);
  });

  it("goes to the daemon's own server while that answers", async () => {
    const r = rig();
    r.use();
    expect(await r.server.runner()).toBe(r.answer);
    expect(r.state.waits).toBe(0);
  });

  it("says how to get the socket of its own server back when the file is gone (#1259)", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(() => {
      throw new Error("error connecting to /x (No such file or directory)");
    });
    const error = new TmuxError('its file is gone. Run "kill -USR1 7".', "TMUX_UNAVAILABLE");
    r.ask.mockResolvedValue({ answer: "unknown", error });
    await expect(r.server.runner()).rejects.toThrow(
      'nothing was started: its file is gone. Run "kill -USR1 7". ',
    );
    expect(r.made).not.toHaveBeenCalled();
  });

  it("goes to a new server once the own one is gone, without asking it", async () => {
    const r = rig();
    r.use();
    r.state.alive = false;
    expect(await r.server.runner()).toBe(r.fresh);
    expect(r.answer).not.toHaveBeenCalled();
  });

  it("waits for a server that no longer answers to end", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(() => {
      queueMicrotask(() => (r.state.alive = false));
      throw new Error("server exited unexpectedly");
    });
    expect(await r.server.runner()).toBe(r.fresh);
  });

  it("never goes past a server that is alive but does not answer", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(() => {
      throw new Error("timed out");
    });
    const refused = r.server.runner();
    await expect(refused).rejects.toBeInstanceOf(TmuxNotAnsweringError);
    await expect(refused).rejects.toThrow("so nothing was started: timed out.");
    expect(r.state.waits).toBe(50);
    r.state.other = null; // Nobody can tell whether it is another process.
    await expect(r.server.runner()).rejects.toThrow("timed out");
    expect(r.fresh).not.toHaveBeenCalled();
  });

  it("goes past a server whose number another process has (#1124)", async () => {
    const r = rig();
    r.use();
    r.state.other = true;
    expect(await r.server.runner()).toBe(r.answer);
    expect(r.isOther).not.toHaveBeenCalled();
    r.answer.mockImplementation(() => {
      throw new Error("no server running");
    });
    expect(await r.server.runner()).toBe(r.fresh);
    expect(r.state.waits).toBe(0);
    expect(r.isOther).toHaveBeenCalledTimes(1);
  });

  it("goes on with the runner that comes for its new socket file (#1125)", async () => {
    const r = rig();
    r.use();
    const next = vi.fn((_args: readonly string[]) => "");
    r.answer.mockImplementation(() => {
      queueMicrotask(() => r.server.use({ identity: { pid: "7", startTime: "1" }, run: next }));
      throw new Error("Unix socket authority changed before use");
    });
    expect(await r.server.runner()).toBe(next);
    expect(r.fresh).not.toHaveBeenCalled();
  });

  it("does not take a process it may not signal for a gone one", async () => {
    const own = vi.fn((_args: readonly string[]) => "");
    const server = createSessionCreationServer(named as Authority, { fresh: () => () => "" });
    server.use({ identity: { pid: "1", startTime: "1" }, run: own });
    expect(await server.runner()).toBe(own);
  });

  it("says that the own server is gone only once its process is", () => {
    const r = rig();
    r.state.alive = false;
    expect(r.server.ownGone()).toBe(false); // There was none yet.
    r.use();
    expect(r.server.ownGone()).toBe(true);
    r.state.alive = true;
    r.answer.mockImplementation(() => {
      throw new Error("timed out");
    });
    expect(r.server.ownGone()).toBe(false);
  });

  it("starts no server at a path that someone else chose", async () => {
    const r = rig(atPath);
    r.use();
    r.state.alive = false;
    expect(await r.server.runner()).toBe(r.answer);
  });
});
