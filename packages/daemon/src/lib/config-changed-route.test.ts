import { DAEMON_WIRE_PROTOCOL_VERSION, type CanonicalDaemonInfo } from "@tmux-ide/contracts";
import { expect, it, vi } from "vitest";
import { createApp } from "../command-center/server.ts";
import { broadcastConfigChanged } from "../command-center/ws-events.ts";
import { __setCliActionBridgeDepsForTests, reportConfigChanged } from "./cli-action-bridge.ts";

vi.mock("../command-center/ws-events.ts", async (original) => ({
  ...(await original<typeof import("../command-center/ws-events.ts")>()),
  broadcastConfigChanged: vi.fn(),
}));

/**
 * `tmux-ide config` writes the file itself and ignores the daemon's answer, so
 * nothing else would say that the route is gone: open apps would show the old
 * config until they read it again.
 */
it("a changed config reaches the open apps through the daemon's own route", async () => {
  const daemon: CanonicalDaemonInfo = {
    pid: process.pid,
    port: 6060,
    protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
    productVersion: "2.9.36",
    instanceId: "20000000-0000-4000-8000-000000000002",
    startedAt: "2026-12-28T00:00:00.000Z",
    bindHostname: "127.0.0.1",
    authToken: "owner-only-token",
  };
  const app = createApp();
  const answers: number[] = [];
  const restore = __setCliActionBridgeDepsForTests({
    fetch: (async (input: string, init?: RequestInit) => {
      const response = await app.request(new URL(input).pathname, init);
      answers.push(response.status);
      return response;
    }) as typeof globalThis.fetch,
    readCanonicalDaemonInfo: () => daemon,
    isCanonicalDaemonAlive: async () => true,
  });
  try {
    await reportConfigChanged("two words/twin");
  } finally {
    restore();
  }
  expect(answers).toEqual([200]);
  expect(vi.mocked(broadcastConfigChanged).mock.calls).toEqual([["two words/twin"]]);
});
