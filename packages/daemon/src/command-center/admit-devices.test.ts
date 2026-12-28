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

  it("refuses a method nobody registered on a route it may read", async () => {
    const devices = new DeviceAccess();
    devices.admit({ deviceId: "phone", rights: "read-only", credential: CREDENTIAL });
    const app = createApp({ remoteAccess: { ownerToken: OWNER }, devices });
    const response = await app.request("http://localhost/api/sessions", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${CREDENTIAL}` },
    });
    expect(response.status).toBe(403);
  });
});
