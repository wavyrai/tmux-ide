import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionInfo } from "../../command-center/discovery.ts";
import {
  broadcastResourceChanged,
  handleWsEventsConnection,
  _setResourceObservationOverrideForTests,
  _setFleetFactsReadersForTests,
  _stopFleetFactsObserverForTests,
  _detachProjectRegistryListenerForTests,
  _resetResourceEventJournalForTests,
} from "../../command-center/ws-events.ts";

const ALPHA: SessionInfo = { name: "alpha", dir: "/tmp/alpha", panes: [] };
const identity = {
  protocolVersion: 1,
  productVersion: "2.8.0",
  instanceId: "9bcf33b0-c837-4a94-b5e8-c0977f54464f",
  startedAt: "2026-07-21T00:00:00.000Z",
} as const;
class Socket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  receive(value: unknown) {
    this.emit("message", JSON.stringify(value), false);
  }
  disconnect() {
    this.readyState = 3;
    this.emit("close");
  }
}
const frames = (socket: Socket) => socket.sent.map((value) => JSON.parse(value));
const types = (socket: Socket) => frames(socket).map(({ type }) => type);
const settled = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  _setFleetFactsReadersForTests({
    readSessions: async () => ({ sessions: [], adopted: [] }),
    readAgents: async () => new Map(),
  });
});
afterEach(() => {
  _setResourceObservationOverrideForTests(null);
  _setFleetFactsReadersForTests(null);
  _stopFleetFactsObserverForTests();
  _detachProjectRegistryListenerForTests();
  _resetResourceEventJournalForTests();
  vi.useRealTimers();
});
it("semantic multi-session subscription acknowledges interests without legacy discovery", async () => {
  const release = vi.fn();
  const acquire = vi.fn(() => ({
    release,
    ready: Promise.resolve({ status: "installed" as const }),
  }));
  _setResourceObservationOverrideForTests(acquire);
  const socket = new Socket();
  const readSessions = vi.fn(async () => [ALPHA]);
  handleWsEventsConnection(socket, identity, { mode: "semantic", readSessions });
  try {
    socket.receive({
      type: "subscribe",
      sessions: Array.from({ length: 32 }, (_, i) => `session-${i}`),
      legacyEvents: false,
      interestRevision: 1,
      interests: [{ resource: "workspace-files", workspaceName: "alpha" }],
    });
    await settled();
    expect(readSessions).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(socket.sent.map((value) => JSON.parse(value))).toContainEqual({
      type: "resource.interests-ack",
      interestRevision: 1,
      sequence: 0,
      unavailableInterests: [],
    });
  } finally {
    socket.disconnect();
  }
  expect(release).toHaveBeenCalledTimes(1);
});

/** A socket whose reads of tmux the test answers, in the order in which they began. */
function connect() {
  const answers: ((sessions: SessionInfo[] | null) => void)[] = [];
  const socket = new Socket();
  handleWsEventsConnection(socket, identity, {
    readSessions: () => new Promise((resolve) => answers.push(resolve)),
  });
  return { socket, answers };
}
const change = (resource: "fleet-catalog" | "workspace-catalog") =>
  broadcastResourceChanged({ workspaceName: null, resource }, identity.instanceId);

it("names no session in the first message that the person didn't open", async () => {
  const folder = mkdtempSync(join(tmpdir(), "tmux-ide-hello-"));
  const registry = new WorkspaceRegistry({ dir: folder, listSessions: () => [] });
  await registry.load();
  registry.add({ name: "alpha", projectDir: folder });
  _setDefaultWorkspaceRegistryForTests(registry);
  try {
    const { socket, answers } = connect();
    answers[0]!([ALPHA, { ...ALPHA, name: "private" }]);
    await settled();
    expect(frames(socket)).toMatchObject([{ type: "hello", sessions: [{ name: "alpha" }] }]);
    expect(socket.sent.join()).not.toContain("private");
    socket.disconnect();
  } finally {
    _setDefaultWorkspaceRegistryForTests(null);
    rmSync(folder, { recursive: true, force: true });
  }
});

it("names the sessions in the first message, and nothing overtakes it", async () => {
  const { socket, answers } = connect();
  change("fleet-catalog");
  socket.receive({ type: "ping" });
  await vi.advanceTimersByTimeAsync(499);
  expect(socket.sent).toEqual([]);
  answers[0]!([ALPHA]);
  await settled();
  change("workspace-catalog");
  expect(frames(socket)).toMatchObject([
    // The events below come after it: their numbers do too.
    { type: "hello", sessions: [{ name: "alpha", dir: "/tmp/alpha" }], eventSequence: 0 },
    { type: "resource.changed", resource: "fleet-catalog", sequence: 1 },
    { type: "pong" },
    { type: "resource.changed", resource: "workspace-catalog", sequence: 2 },
  ]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(types(socket)).not.toContain("sessions.changed");
  expect(answers).toHaveLength(1);
  socket.disconnect();
});

it("sends an empty list to a client when tmux is late, and says when it has answered", async () => {
  const { socket, answers } = connect();
  change("fleet-catalog");
  await vi.advanceTimersByTimeAsync(500);
  // Exactly these fields: the versions in use refuse a hello with another one.
  expect(frames(socket)[0]).toEqual({
    type: "hello",
    daemon: identity,
    sessions: [],
    eventSequence: 0,
  });
  expect(types(socket)).toEqual(["hello", "resource.changed"]);
  answers[0]!(null);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(types(socket)).not.toContain("sessions.changed");
  answers[1]!([ALPHA]);
  await settled();
  expect(types(socket)).toEqual(["hello", "resource.changed", "sessions.changed"]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(answers).toHaveLength(2);
  socket.disconnect();
});

it("doesn't wait for a tmux that refuses, and stops asking when the client is gone", async () => {
  const { socket, answers } = connect();
  answers[0]!(null);
  await settled();
  expect(frames(socket)).toMatchObject([{ type: "hello", sessions: [] }]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(answers).toHaveLength(2);
  socket.disconnect();
  answers[1]!(null);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(answers).toHaveLength(2);
  expect(socket.sent).toHaveLength(1);
});

it("sends the snapshot of a session as soon as tmux answers", async () => {
  const { socket, answers } = connect();
  answers[0]!([ALPHA]);
  await settled();
  socket.receive({ type: "subscribe", sessions: ["alpha", "missing", "left"] });
  socket.receive({ type: "unsubscribe", sessions: ["left"] });
  for (const answer of answers.slice(1)) answer(null);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(types(socket)).toEqual(["hello"]);
  for (const answer of answers.slice(4)) answer([ALPHA, { ...ALPHA, name: "left" }]);
  await settled();
  expect(frames(socket).slice(1)).toEqual([
    {
      type: "snapshot",
      sessionName: "alpha",
      data: { project: { session: "alpha", dir: "/tmp/alpha", panes: [] } },
    },
  ]);
  socket.disconnect();
});
