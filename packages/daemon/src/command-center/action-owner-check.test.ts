import { ACTION_NAMES, type ActionName } from "@tmux-ide/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./server.ts";

const OWNER = "owner-token";
/** Accepted by the gate on `/api`, but it isn't the owner's. */
const BYPASS = "bypass-token";

/** What the CLI and plugins call with the owner token and nothing else. */
const WITHOUT_OPERATION_ID: readonly ActionName[] = [
  "terminal.respawn",
  "terminal.stop",
  "config.set",
  "config.addPane",
  "config.removePane",
  "config.addRow",
  "config.enableTeam",
  "config.disableTeam",
  "app.setRemoteAccess",
  "workspace.window.link.select",
  "workspace.window.link.unlink",
];

afterEach(() => vi.restoreAllMocks());

function post(name: string, bearer: string, ownerToken: string | null = OWNER) {
  const app = createApp({ remoteAccess: { localBypassToken: BYPASS, ownerToken } });
  return app.request(`http://localhost/api/v2/action/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    // Refused by every handler's own schema, so nothing runs.
    body: JSON.stringify("nothing"),
  });
}

describe("the owner check of actions", () => {
  it("covers every action", async () => {
    for (const name of ACTION_NAMES) {
      expect([name, (await post(name, BYPASS)).status]).toEqual([name, 401]);
      expect([name, (await post(name, BYPASS, null)).status]).toEqual([name, 503]);
    }
  });

  it("asks the released CLI and plugins for nothing new", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const name of WITHOUT_OPERATION_ID) {
      const response = await post(name, OWNER);
      expect([name, await response.json()]).toEqual([
        name,
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "validation_failed" }),
        }),
      ]);
    }
  });

  it("leaves an unknown name to the dispatcher", async () => {
    expect(await (await post("no.such.action", OWNER)).json()).toMatchObject({ ok: false });
  });
});
