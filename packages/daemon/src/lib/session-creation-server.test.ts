import { randomUUID } from "node:crypto";
import { describe, expect, it, vi, type Mock } from "vitest";
import { classifyTmuxError, TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { createSessionCreationServer } from "./session-creation-server.ts";
import { sessionTmuxError, sessionTmuxRun, TmuxNotAnsweringError } from "./tmux-unanswered.ts";

const named = { executablePath: "/fixture/tmux", socketSelector: { kind: "name", name: "x" } };
const atPath = { executablePath: "/fixture/tmux", socketSelector: { kind: "path", path: "/x" } };
type Authority = Parameters<typeof createSessionCreationServer>[0];

function rig(authority: object = named, signal?: AbortSignal) {
  const state = { alive: true, waits: 0, other: false as boolean | null };
  const answer = vi.fn(async (_args: readonly string[]) => "");
  const fresh = vi.fn(async (_args: readonly string[]) => "");
  const isOther = vi.fn(async () => state.other);
  const ask = vi.fn(async (): Promise<TmuxAnswer> => ({ answer: "no-server" }));
  const made = vi.fn((_options: { readonly mayStartServer: boolean }) => fresh);
  const server = createSessionCreationServer(authority as Authority, {
    alive: () => state.alive,
    isOther,
    delay: async () => void (state.waits += 1),
    ask,
    fresh: made,
    signal,
  });
  const use = () => server.use({ identity: { pid: "7", startTime: "1" }, runAsync: answer });
  return { state, answer, ask, made, fresh, isOther, server, use };
}

/** Which of these gets the commands of the next new session. */
async function reached(
  server: ReturnType<typeof createSessionCreationServer>,
  ...runners: Mock<(args: readonly string[]) => Promise<string>>[]
) {
  const command = ["new-session", randomUUID()];
  const run = await server.runner();
  await run(command).catch(() => undefined);
  return runners.find((runner) => runner.mock.calls.some(([args]) => args === command));
}

const failure = (stderr: string) => Object.assign(new Error("Command failed"), { stderr });

describe("the runner of a new session", () => {
  it("fails with the reasons that the blocking one gives", async () => {
    const run = sessionTmuxRun(async ([why]) => Promise.reject(failure(why!)));
    await expect(run(["can't find session: x"])).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    });
    await expect(run(["no server running on /x"])).rejects.toMatchObject({
      code: "TMUX_UNAVAILABLE",
    });
    const other = new Error("Tmux server generation changed before command execution");
    await expect(sessionTmuxRun(() => Promise.reject(other))([])).rejects.toBe(other);
    const late = new TmuxReadStopped("late");
    const slow = sessionTmuxRun(() => Promise.reject(Object.assign(late, { stderr: "" })));
    await expect(slow([])).rejects.toBe(late);
    expect(sessionTmuxError(late)).toBe(late);
  });

  it("proves nothing once the daemon stops", async () => {
    const stop = new AbortController();
    const run = sessionTmuxRun(async (_args, signal) => {
      expect(signal).toBe(stop.signal);
      stop.abort();
      throw new Error("Tmux read cancelled");
    }, stop.signal);
    await expect(run([])).rejects.toBeInstanceOf(TmuxReadStopped);
  });
});

describe("where a new session goes (#1089)", () => {
  it("goes to whatever the daemon's socket has while it knows no server", async () => {
    const r = rig();
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.fresh);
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

  // Else a person whose lsof never answers gets no way out (#1198).
  it("names the command that says what to do, when the app can't show that", () => {
    const more = new TmuxNotAnsweringError(new Error("lsof did not answer.\n  Do this: …"));
    expect(more.message).toContain(
      `started: lsof did not answer. Your sessions can still be there. Try again when tmux answers, or run "tmux-ide restore --dry-run" to see what you can do.`,
    );
    expect(new TmuxNotAnsweringError(new Error("busy")).message).not.toContain("tmux-ide restore");
  });

  it("goes to the daemon's own server while that answers", async () => {
    const r = rig();
    r.use();
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.answer);
    expect(r.state.waits).toBe(0);
  });

  it("says how to get the socket of its own server back when the file is gone (#1259)", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(async () => {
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
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.fresh);
    expect(r.answer).not.toHaveBeenCalled();
  });

  it("waits for a server that no longer answers to end", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(async () => {
      queueMicrotask(() => (r.state.alive = false));
      throw new Error("server exited unexpectedly");
    });
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.fresh);
  });

  it("never goes past a server that is alive but does not answer", async () => {
    const r = rig();
    r.use();
    r.answer.mockImplementation(async () => {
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

  it("waits for no server to end once the daemon stops", async () => {
    const stop = new AbortController();
    const r = rig(named, stop.signal);
    r.use();
    r.answer.mockImplementation(async () => {
      stop.abort();
      throw new Error("Tmux read cancelled");
    });
    await expect(r.server.runner()).rejects.toBeInstanceOf(TmuxNotAnsweringError);
    expect(r.state.waits).toBe(0);
  });

  it.each([
    ["on its socket", false],
    ["why its own server is silent", true],
  ])("looks no further %s once the daemon stops (#1238)", async (_, own) => {
    for (const when of ["before", "meanwhile"]) {
      const stop = new AbortController();
      const r = rig(named, stop.signal);
      if (own) r.use();
      r.answer.mockRejectedValue(new Error("/x (No such file or directory)"));
      // Who has a socket without its file can take long to find out.
      r.ask.mockImplementation(() => new Promise(() => {}));
      if (when === "before") stop.abort();
      const refused = expect(r.server.runner()).rejects.toBeInstanceOf(TmuxNotAnsweringError);
      if (when === "meanwhile") {
        await vi.waitFor(() => expect(r.ask).toHaveBeenCalledOnce());
        stop.abort();
      }
      await refused;
      expect(r.made).not.toHaveBeenCalled();
    }
  });

  it("goes past a server whose number another process has (#1124)", async () => {
    const r = rig();
    r.use();
    r.state.other = true;
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.answer);
    expect(r.isOther).not.toHaveBeenCalled();
    r.answer.mockImplementation(async () => {
      throw new Error("no server running");
    });
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.fresh);
    expect(r.state.waits).toBe(0);
    expect(r.isOther).toHaveBeenCalledTimes(1);
  });

  it("goes on with the runner that comes for its new socket file (#1125)", async () => {
    const r = rig();
    r.use();
    const next = vi.fn(async (_args: readonly string[]) => "");
    r.answer.mockImplementation(async () => {
      queueMicrotask(() =>
        r.server.use({ identity: { pid: "7", startTime: "1" }, runAsync: next }),
      );
      throw new Error("Unix socket authority changed before use");
    });
    expect(await reached(r.server, r.answer, next)).toBe(next);
    expect(r.fresh).not.toHaveBeenCalled();
  });

  it("does not take a process it may not signal for a gone one", async () => {
    const own = vi.fn(async (_args: readonly string[]) => "");
    const server = createSessionCreationServer(named as Authority, { fresh: () => async () => "" });
    server.use({ identity: { pid: "1", startTime: "1" }, runAsync: own });
    expect(await reached(server, own)).toBe(own);
  });

  it("says that the own server is gone only once its process is", () => {
    const r = rig();
    r.state.alive = false;
    expect(r.server.ownGone()).toBe(false); // There was none yet.
    r.use();
    expect(r.server.ownGone()).toBe(true);
    r.state.alive = true;
    r.answer.mockImplementation(async () => {
      throw new Error("timed out");
    });
    expect(r.server.ownGone()).toBe(false);
  });

  it("starts no server at a path that someone else chose", async () => {
    const r = rig(atPath);
    r.use();
    r.state.alive = false;
    expect(await reached(r.server, r.answer, r.fresh)).toBe(r.answer);
  });
});
