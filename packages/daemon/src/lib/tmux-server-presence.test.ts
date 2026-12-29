import { describe, expect, it, vi } from "vitest";
import {
  createSharedFleetFactsReaders,
  DaemonFleetFactsObserver,
} from "../command-center/daemon-fleet-facts-observer.ts";
import { createTmuxServerPresence } from "./tmux-server-presence.ts";

const refused = "no server running on /tmp/tmux-501/default";
const failed = (stderr: string) =>
  Object.assign(new Error(`Command failed: tmux list-panes -a\n${stderr}`), { code: 1 });
const row = (pid: string, state: string) =>
  `alpha\t1\t${pid}\t$0\t100\t@1\t%1\t1\t1\tpane.a\twindow.a\t${state}\tcodex`;

describe("tmux server presence (#1085)", () => {
  it.each([
    ["a refused connection", failed(refused), true],
    [
      "a missing socket",
      failed("error connecting to /tmp/tmux-501/default (No such file or directory)"),
      true,
    ],
    ["a wrapped failure", new Error("tmux failed", { cause: failed(refused) }), true],
    ["a socket it may not open", failed("error connecting to /tmp/x (Permission denied)"), false],
    ["a timeout", Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }), false],
    ["a cancelled read", new Error("Tmux read cancelled or deadline exceeded"), false],
    ["a missing tmux program", Object.assign(new Error("ENOENT"), { code: "ENOENT" }), false],
  ])("goes by tmux's words before it knows a server: %s", async (_what, error, absent) => {
    expect(await createTmuxServerPresence().absent(error)).toBe(absent);
  });

  it("goes by the process that the last read named", async () => {
    let running = "42";
    const presence = createTmuxServerPresence({ alive: (pid) => pid === running });
    await presence.observe(() => row("42", "idle:1"))([]);
    expect(await presence.absent(failed(refused))).toBe(false);
    running = "";
    expect(await presence.absent(new Error("anything"))).toBe(true);
  });

  it("goes by the server that the reads go to now", async () => {
    let server = { pid: "41", startTime: "1" };
    const presence = createTmuxServerPresence({
      server: () => server,
      alive: (pid) => pid === "42",
      isOther: async () => false,
    });
    await presence.observe(() => row("41", "idle:1"))([]);
    expect(await presence.absent(failed(refused))).toBe(true);
    server = { pid: "42", startTime: "2" };
    expect(await presence.absent(failed(refused))).toBe(false);
  });

  it.each([
    ["another process has its number", true, true],
    ["it is slow or frozen", false, false],
    ["nobody can tell", null, false],
  ])("a server whose number is in use: %s (#1124)", async (_what, other, absent) => {
    const server = { pid: "41", startTime: "1" };
    const isOther = vi.fn(async () => other);
    const presence = createTmuxServerPresence({ server: () => server, alive: () => true, isOther });
    await presence.observe(() => row("41", "idle:1"))([]);
    expect(isOther).not.toHaveBeenCalled();
    expect(await presence.absent(failed(refused))).toBe(absent);
    expect(isOther).toHaveBeenCalledExactlyOnceWith(server);
  });

  it("says at once whether a known server runs, and learns of a reused number", async () => {
    const server = { pid: "41", startTime: "1" };
    const state = { alive: true, other: false };
    const presence = createTmuxServerPresence({
      server: () => ({ ...server }),
      alive: () => state.alive,
      isOther: async () => state.other,
    });
    expect(createTmuxServerPresence().running()).toBe(false);
    expect(presence.running()).toBe(true);
    state.alive = false;
    expect(presence.running()).toBe(false);
    Object.assign(state, { alive: true, other: true });
    expect(presence.running()).toBe(true);
    await Promise.resolve();
    expect(presence.running()).toBe(false);
  });

  it.each(["readSessions", "readAgents"] as const)(
    "%s gives no answer once cancelled",
    async (read) => {
      const cancel = new AbortController();
      const readers = createSharedFleetFactsReaders(
        () => {
          throw failed(refused);
        },
        async () => {
          cancel.abort();
          return true;
        },
      );
      expect(await readers[read](cancel.signal)).toBeNull();
      expect(await readers[read]()).not.toBeNull();
    },
  );

  it("completes no agent's turn when the server ends and another one starts", async () => {
    let read = (): string => row("41", "working:1");
    let gone = false;
    const presence = createTmuxServerPresence({ alive: () => !gone });
    const completed: string[] = [];
    const changed: string[][] = [];
    const observer = new DaemonFleetFactsObserver({
      ...createSharedFleetFactsReaders(
        presence.observe(() => read()),
        presence.absent,
      ),
      readOnRequest: false,
      onSessionsChanged: () => undefined,
      onAdoptedChanged: () => undefined,
      onAgentSessionsChanged: (sessions) => changed.push([...sessions]),
      onAgentTurnCompleted: ({ sessionName }) => completed.push(sessionName),
    });
    try {
      const { ready } = observer.acquire(["agents"]);
      await ready;
      read = () => {
        throw failed(refused);
      };
      await observer.runOnce();
      expect(changed).toEqual([]);
      gone = true;
      await observer.runOnce();
      expect(changed).toEqual([["alpha"]]);
      gone = false;
      read = () => row("42", "done:2");
      await observer.runOnce();
      expect(changed).toEqual([["alpha"], ["alpha"]]);
      expect(completed).toEqual([]);
      read = () => row("42", "working:3");
      await observer.runOnce();
      read = () => row("42", "done:4");
      await observer.runOnce();
      expect(completed).toEqual(["alpha"]);
    } finally {
      observer.stop();
    }
  });
});
