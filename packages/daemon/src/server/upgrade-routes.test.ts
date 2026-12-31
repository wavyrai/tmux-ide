import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { DeviceAccess } from "../command-center/device-access.ts";
import {
  admitDeviceUpgrades,
  answerUnclaimedUpgrades,
  onUnservedUpgrade,
  onUpgrade,
  undeclaredUpgradeListeners,
} from "./upgrade-routes.ts";

const CREDENTIAL = "device-credential-0123456789-0123456789";

function setup() {
  const server = createServer();
  const devices = new DeviceAccess();
  const grant = devices.admit({ deviceId: "phone", rights: "read-only", credential: CREDENTIAL });
  admitDeviceUpgrades(server, devices);
  const ask = (url: string, headers: readonly (readonly [string, string])[] = []) => {
    const socket = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      resume: vi.fn(),
      destroy: vi.fn(),
    });
    server.emit(
      "upgrade",
      {
        url,
        // As Node does: the first of two Authorization headers wins.
        headers: { authorization: headers.find(([name]) => name === "Authorization")?.[1] },
        rawHeaders: headers.flat(),
      },
      socket as unknown as Socket,
      Buffer.alloc(0),
    );
    return socket;
  };
  return { server, devices, grant, ask };
}
const AS_DEVICE = ["Authorization", `Bearer ${CREDENTIAL}`] as const;

describe("onUpgrade", () => {
  it("hands over the device where it may be, and null for everyone else", () => {
    const { server, devices, grant, ask } = setup();
    const chat = vi.fn();
    const port = vi.fn();
    onUpgrade(server, "chat", (path) => path === "/chat", chat);
    const stop = onUpgrade(server, "port-forward", (path) => path === "/port", port);

    const open = ask("/chat?x=1", [AS_DEVICE]);
    expect(chat.mock.lastCall?.[3]).toBe(grant);
    ask("/chat", [["Authorization", "Bearer owner"]]);
    expect(chat.mock.lastCall?.[3]).toBeNull();

    expect(ask("/port", [AS_DEVICE]).end).toHaveBeenCalledWith(expect.stringContaining("403"));
    expect(port).not.toHaveBeenCalled();
    ask("/port");
    expect(port).toHaveBeenCalledOnce();
    stop();
    ask("/port");
    expect(port).toHaveBeenCalledOnce();

    devices.setRights("phone", null);
    expect(open.destroy).toHaveBeenCalledOnce();
  });

  it("refuses a second credential, or any client id that isn't the device's own", () => {
    const { server, ask } = setup();
    const handle = vi.fn();
    onUpgrade(server, "chat", () => true, handle);
    const id = "X-Tmux-Ide-Host-Client-Id";
    for (const extra of [
      [["Authorization", "Bearer owner"]],
      [[id, "desktop:1"]],
      [
        [id, "device:phone:1"],
        [id, "desktop:1"],
      ],
    ] as [string, string][][])
      expect(ask("/", [AS_DEVICE, ...extra]).end).toHaveBeenCalledOnce();
    expect(handle).not.toHaveBeenCalled();
    ask("/", [AS_DEVICE, [id, "device:phone:1"]]);
    expect(handle).toHaveBeenCalledOnce();
  });

  it("answers a path that no route claims, and only that one", () => {
    const { server, ask } = setup();
    answerUnclaimedUpgrades(server);
    // Also for routes that come and go after it.
    const stop = onUpgrade(server, "port-forward", (path) => path === "/port", vi.fn());
    onUnservedUpgrade(server, (path) => path === "/gone", 410);

    expect(ask("/port").end).not.toHaveBeenCalled();
    expect(ask("/gone").end.mock.calls).toEqual([[expect.stringContaining("410")]]);
    expect(ask("/none").end.mock.calls).toEqual([[expect.stringContaining("404")]]);
    expect(ask("/none", [AS_DEVICE]).end.mock.calls).toEqual([[expect.stringContaining("403")]]);
    stop();
    expect(ask("/port").end.mock.calls).toEqual([[expect.stringContaining("404")]]);
    expect(undeclaredUpgradeListeners(server)).toBe(0);
  });

  it("tells a listener added past it", () => {
    const { server } = setup();
    onUpgrade(server, "chat", () => true, vi.fn());
    onUnservedUpgrade(server, () => false, 410);
    expect(undeclaredUpgradeListeners(server)).toBe(0);
    server.on("upgrade", () => undefined);
    expect(undeclaredUpgradeListeners(server)).toBe(1);
  });
});
