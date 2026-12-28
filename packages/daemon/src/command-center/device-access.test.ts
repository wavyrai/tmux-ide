import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { DeviceAccess, deviceMayUseClientId } from "./device-access.ts";

const PHONE = "phone-credential-0123456789-0123456789";
const TABLET = "tablet-credential-0123456789-012345678";
const bearer = (credential: string) => ({ authorization: `Bearer ${credential}`, socket: null });

function devices() {
  const access = new DeviceAccess();
  const phone = access.admit({ deviceId: "phone", rights: "full", credential: PHONE });
  const tablet = access.admit({ deviceId: "tablet", rights: "read-only", credential: TABLET });
  return { access, phone, tablet };
}

describe("DeviceAccess", () => {
  it("knows a device by its exact credential only", () => {
    const { access, phone, tablet } = devices();
    expect(access.identify(bearer(PHONE))).toBe(phone);
    expect(access.identify(bearer(TABLET))).toBe(tablet);
    for (const authorization of [
      null,
      undefined,
      "",
      PHONE,
      `bearer ${PHONE}`,
      `Bearer ${PHONE} `,
      `Bearer ${PHONE.slice(0, -1)}`,
      "Bearer phone",
      "Bearer ",
    ])
      expect(access.identify({ authorization, socket: null })).toBeNull();
    expect(new DeviceAccess().identify(bearer(PHONE))).toBeNull();
  });

  it("refuses a short or reused credential, and an id that could pass for another", () => {
    const { access } = devices();
    const admit = (deviceId: string, credential: string) => () =>
      access.admit({ deviceId, credential, rights: "full" });
    expect(admit("other", "short")).toThrow("too short");
    expect(admit("other", PHONE)).toThrow("already in use");
    for (const id of ["", "a:b", "a b", "x".repeat(65)])
      expect(admit(id, `${PHONE}-new`)).toThrow("Invalid device id");
  });

  it("lowering ends what the device has and gives its credential the new rights", () => {
    const { access, phone, tablet } = devices();
    let seenWhileClosing: unknown;
    const closed = vi.fn(() => {
      seenWhileClosing = access.identify(bearer(PHONE))?.rights;
    });
    phone.hold(closed);
    phone.hold(closed);
    const other = vi.fn();
    tablet.hold(other);

    access.setRights("phone", "read-only");
    expect(closed).toHaveBeenCalledTimes(2);
    // Anything that comes back while the old connections close is read-only already.
    expect(seenWhileClosing).toBe("read-only");
    expect(phone.ended).toBe(true);
    const now = access.identify(bearer(PHONE))!;
    expect(now).not.toBe(phone);
    expect(now).toMatchObject({ deviceId: "phone", rights: "read-only", ended: false });
    expect(tablet.ended).toBe(false);
    expect(other).not.toHaveBeenCalled();
  });

  it("removing ends every credential of that device", () => {
    const { access, phone, tablet } = devices();
    const second = access.admit({
      deviceId: "phone",
      rights: "full",
      credential: `${PHONE}-second`,
    });
    // While the first closes, the second can't get in as it was either.
    const left: unknown[] = [];
    for (const grant of [phone, second])
      grant.hold(() =>
        left.push(access.identify(bearer(PHONE)), access.identify(bearer(`${PHONE}-second`))),
      );
    access.setRights("phone", null);
    expect(left).toEqual([null, null, null, null]);
    expect([phone.ended, second.ended, tablet.ended]).toEqual([true, true, false]);
    expect(access.identify(bearer(PHONE))).toBeNull();
    expect(access.identify(bearer(`${PHONE}-second`))).toBeNull();
    expect(access.identify(bearer(TABLET))).toBe(tablet);
  });

  it("closes at once what is held too late, forgets what is gone, and survives a failure", () => {
    const { access, phone } = devices();
    const gone = vi.fn();
    phone.hold(gone)();
    phone.hold(() => {
      throw new Error("stuck");
    });
    const after = vi.fn();
    phone.hold(after);
    access.setRights("phone", null);
    expect(gone).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledOnce();
    const late = vi.fn();
    phone.hold(late);
    expect(late).toHaveBeenCalledOnce();
  });

  it("holds a kept-alive connection once and drops it when it closes", () => {
    const { access, phone } = devices();
    const socket = () => {
      const fake = Object.assign(new EventEmitter(), { destroy: vi.fn() });
      return fake as typeof fake & Socket;
    };
    const open = socket();
    phone.holdSocket(open);
    phone.holdSocket(open);
    expect(open.listenerCount("close")).toBe(1);
    const closed = socket();
    phone.holdSocket(closed);
    closed.emit("close");
    access.setRights("phone", null);
    expect(open.destroy).toHaveBeenCalledOnce();
    expect(closed.destroy).not.toHaveBeenCalled();
  });

  it("lets a device name only itself as client", () => {
    const { phone } = devices();
    expect(deviceMayUseClientId(phone, undefined)).toBe(true);
    expect(deviceMayUseClientId(phone, "device:phone:window-1")).toBe(true);
    for (const id of ["", "device:phone", "device:phone2:x", "device:tablet:x", "desktop:x"])
      expect(deviceMayUseClientId(phone, id)).toBe(false);
  });
});
