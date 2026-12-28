import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceAccess, type DeviceRights } from "./device-access.ts";
import { createApp } from "./server.ts";

const OWNER = "owner-token";
const CREDENTIAL = "device-credential-0123456789-0123456789";
const SECRET = "/Users/someone/project/secret.yml";

afterEach(() => vi.restoreAllMocks());

function daemon(rights: DeviceRights) {
  const devices = new DeviceAccess();
  devices.admit({ deviceId: "phone", rights, credential: CREDENTIAL });
  const app = createApp({
    remoteAccess: { ownerToken: OWNER },
    devices,
    // A readable route that breaks in a way nobody caught.
    chatLaneAvailable: () => {
      throw new Error(SECRET);
    },
  });
  return (path: string, bearer: string, headers = {}) =>
    app.request(`http://localhost${path}`, {
      headers: { Authorization: `Bearer ${bearer}`, ...headers },
      ...(path.startsWith("/api/v2/") ? { method: "POST", body: "{}" } : {}),
    });
}

describe("admitDeviceRequests", () => {
  it("refuses a request under another client's name, and only for a device", async () => {
    const get = daemon("full");
    const as = (id: string) => ({ "X-Tmux-Ide-Host-Client-Id": id });
    expect((await get("/healthz", CREDENTIAL, as("device:phone:1"))).status).toBe(200);
    expect((await get("/healthz", CREDENTIAL, as("desktop:1"))).status).toBe(403);
    expect((await get("/healthz", CREDENTIAL, as("device:tablet:1"))).status).toBe(403);
    expect((await get("/healthz", OWNER, as("desktop:1"))).status).toBe(200);
  });

  it("doesn't tell a Read-only device what went wrong inside", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = async (rights: DeviceRights, bearer: string) => {
      const response = await daemon(rights)("/api/v2/capabilities?chatLane=1", bearer);
      return [response.status, await response.json()];
    };
    expect(await broken("read-only", CREDENTIAL)).toEqual([500, { error: "The request failed" }]);
    expect(await broken("full", CREDENTIAL)).toEqual([500, { error: SECRET }]);
    expect(await broken("read-only", OWNER)).toEqual([500, { error: SECRET }]);
  });

  it.each(["full", "read-only"] as const)(
    "refuses a %s device a route nobody decided on",
    async (rights) => {
      const devices = new DeviceAccess();
      devices.admit({ deviceId: "phone", rights, credential: CREDENTIAL });
      const app = createApp({ remoteAccess: { ownerToken: OWNER }, devices });
      app.get("/api/added-later", (c) => c.json({}));
      const ask = async (path: string, bearer: string, method = "GET") =>
        (
          await app.request(`http://localhost${path}`, {
            method,
            headers: { Authorization: `Bearer ${bearer}` },
          })
        ).status;
      expect(await ask("/api/added-later", OWNER)).toBe(200);
      expect(await ask("/api/added-later", CREDENTIAL)).toBe(403);
      expect(await ask("/api/nowhere", CREDENTIAL)).toBe(403);
      expect(await ask("/api/sessions", CREDENTIAL, "DELETE")).toBe(403);
    },
  );

  it("needs every route that matches to allow it", async () => {
    const devices = new DeviceAccess();
    devices.admit({ deviceId: "phone", rights: "full", credential: CREDENTIAL });
    const app = createApp({ remoteAccess: { ownerToken: OWNER }, devices });
    app.get("/:anything", (c) => c.json({}));
    const response = await app.request("http://localhost/healthz", {
      headers: { Authorization: `Bearer ${CREDENTIAL}` },
    });
    expect(response.status).toBe(403);
  });
});
