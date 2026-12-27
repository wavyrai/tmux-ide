import { describe, expect, it, vi } from "vitest";
import { createSessionCreationServer } from "./session-creation-server.ts";

const named = { executablePath: "/fixture/tmux", socketSelector: { kind: "name", name: "x" } };
const atPath = { executablePath: "/fixture/tmux", socketSelector: { kind: "path", path: "/x" } };
type Authority = Parameters<typeof createSessionCreationServer>[0];

function rig(authority: object = named) {
  const state = { alive: true, waits: 0 };
  const answer = vi.fn((_args: readonly string[]) => "");
  const fresh = vi.fn((_args: readonly string[]) => "");
  const server = createSessionCreationServer(authority as Authority, {
    alive: () => state.alive,
    delay: async () => void (state.waits += 1),
    fresh: () => fresh,
  });
  const use = () => server.use({ identity: { pid: "7", startTime: "1" }, run: answer });
  return { state, answer, fresh, server, use };
}

describe("where a new session goes (#1089)", () => {
  it("goes to whatever the daemon's socket has while it knows no server", async () => {
    const r = rig();
    expect(await r.server.runner()).toBe(r.fresh);
  });

  it("goes to the daemon's own server while that answers", async () => {
    const r = rig();
    r.use();
    expect(await r.server.runner()).toBe(r.answer);
    expect(r.state.waits).toBe(0);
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
    await expect(r.server.runner()).rejects.toThrow("timed out");
    expect(r.state.waits).toBe(50);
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
