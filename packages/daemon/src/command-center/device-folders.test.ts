import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setExecutor } from "../widgets/lib/pane-comms.ts";
import { DeviceAccess, type DeviceRights } from "./device-access.ts";
import { _setTmuxRunner, readSessions } from "./discovery.ts";
import { createApp } from "./server.ts";
import { sessionRows } from "../../test-support/session-rows.ts";
import { _setFleetFactsReadersForTests, handleWsEventsConnection } from "./ws-events.ts";

const OWNER = "owner-token";
const CREDENTIAL = "device-credential-0123456789-0123456789";
const FOLDER = "/Users/someone/secret-client/shop";

const restores: (() => void)[] = [];
beforeEach(() => {
  restores.push(
    _setTmuxRunner(() => sessionRows({ name: "work", dir: FOLDER })),
    _setExecutor(() => ""),
    () => _setFleetFactsReadersForTests(null),
  );
  _setFleetFactsReadersForTests({
    readSessions: async () => ({ sessions: [], adopted: [] }),
    readAgents: async () => new Map(),
  });
});
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function admitted(rights: DeviceRights) {
  const devices = new DeviceAccess();
  const grant = devices.admit({ deviceId: "phone", rights, credential: CREDENTIAL });
  return { devices, grant };
}

/** The answer, or of a stream its first event. */
async function ask(path: string, rights: DeviceRights, bearer = CREDENTIAL): Promise<string> {
  const { devices } = admitted(rights);
  const app = createApp({ remoteAccess: { ownerToken: OWNER }, devices });
  const response = await app.request(`http://localhost${path}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(value);
}

describe("the folder of a session, by who asks", () => {
  it.each([
    "/api/sessions",
    "/api/project/work",
    "/api/project/work/stream",
    "/api/events", // session_added
  ])("GET %s tells a Read-only device only its name", async (path) => {
    const seen = await ask(path, "read-only");
    expect(seen).toContain('"dir":"shop"');
    expect(seen).not.toContain("secret-client");
    expect(await ask(path, "full")).toContain(`"dir":"${FOLDER}"`);
    expect(await ask(path, "read-only", OWNER)).toContain(`"dir":"${FOLDER}"`);
  });

  it.each([
    ["read-only", "shop"],
    ["full", FOLDER],
    [null, FOLDER],
  ] as const)("the event socket of %s says %s", async (rights, dir) => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      sent: [] as string[],
      send: (data: string) => socket.sent.push(data),
      close: () => undefined,
    });
    const identity = {
      protocolVersion: 1,
      productVersion: "2.9.35",
      instanceId: "9bcf33b0-c837-4a94-b5e8-c0977f54464f",
      startedAt: "2026-12-28T00:00:00.000Z",
    } as const;
    handleWsEventsConnection(socket as never, identity, {
      device: rights && admitted(rights).grant,
      readSessions,
    });
    socket.emit("message", JSON.stringify({ type: "subscribe", sessions: ["work"] }), false);
    await vi.waitFor(() => expect(socket.sent.join()).toContain('"snapshot"'));
    socket.emit("close");
    const frames = socket.sent.map((text) => JSON.parse(text));
    expect(frames.find((frame) => frame.type === "hello").sessions).toEqual([
      { name: "work", dir },
    ]);
    expect(frames.find((frame) => frame.type === "snapshot").data.project.dir).toBe(dir);
  });
});
