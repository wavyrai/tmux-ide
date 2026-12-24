/** Card #919: the remote-access token is for the caller that asked for it. */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createActionDispatcher } from "../../command-center/actions/dispatcher.ts";
import { _setTmuxRunner } from "../../command-center/discovery.ts";
import {
  _detachProjectRegistryListenerForTests,
  _stopFleetFactsObserverForTests,
  handleWsEventsConnection,
} from "../../command-center/ws-events.ts";

class EventsSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

let settingsDir: string;
let previousSettingsDir: string | undefined;
let restoreTmux: () => void;

beforeEach(() => {
  settingsDir = mkdtempSync(join(tmpdir(), "tmux-ide-remote-token-"));
  previousSettingsDir = process.env.TMUX_IDE_SETTINGS_DIR;
  process.env.TMUX_IDE_SETTINGS_DIR = settingsDir;
  restoreTmux = _setTmuxRunner(() => "");
});
afterEach(() => {
  restoreTmux();
  _stopFleetFactsObserverForTests();
  _detachProjectRegistryListenerForTests();
  if (previousSettingsDir === undefined) delete process.env.TMUX_IDE_SETTINGS_DIR;
  else process.env.TMUX_IDE_SETTINGS_DIR = previousSettingsDir;
  rmSync(settingsDir, { recursive: true, force: true });
});

it("returns the remote-access token to the caller and in no event", async () => {
  const instanceId = "20000000-0000-4000-8000-000000000002";
  const socket = new EventsSocket();
  handleWsEventsConnection(socket as never, {
    protocolVersion: 1,
    productVersion: "2.9.32",
    instanceId,
    startedAt: "2026-12-24T00:00:00.000Z",
  });
  const app = new Hono();
  // No broadcast override: this is the daemon's own path to /ws/events.
  app.post("/api/v2/action/:name", createActionDispatcher({ daemonInstanceId: instanceId }));
  const set = async (enabled: boolean) => {
    const response = await app.request("http://localhost/api/v2/action/app.setRemoteAccess", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    return (await response.json()) as { result: { token: string | null } };
  };

  const { token } = (await set(true)).result;
  expect(token).toMatch(/^[\w-]{43}$/u);
  await set(false);

  const completed = socket.sent
    .map((data) => JSON.parse(data))
    .filter((frame) => frame.type === "action.complete");
  expect(completed).toEqual([
    { type: "action.complete", name: "app.setRemoteAccess", result: { enabled: true } },
    { type: "action.complete", name: "app.setRemoteAccess", result: { enabled: false } },
  ]);
  expect(socket.sent.join("\n")).not.toContain(token);
  socket.close();
});
