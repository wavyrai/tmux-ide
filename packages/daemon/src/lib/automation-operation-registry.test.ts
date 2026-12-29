import { describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_PANE_CAPACITY,
  AUTOMATION_PANE_GUARANTEE,
  AutomationOperationBusyError,
  AutomationOperationRegistry,
} from "./automation-operation-registry.ts";

describe("automation admission and retry retention", () => {
  it("captures the admitted operation id before yielding", async () => {
    const registry = new AutomationOperationRegistry<number>();
    const handle = { ...registry.reserve("a", "pane") };
    const admittedId = handle.operationId;
    const effect = vi.fn(() => 1);
    const pending = registry.execute(handle, "a", effect);
    handle.operationId = "changed";
    await pending;
    expect(effect).toHaveBeenCalledWith(admittedId);
  });

  it("marks serialization failure unknown without retaining an active slot forever", async () => {
    let now = 0;
    const registry = new AutomationOperationRegistry<unknown>({
      capacity: 1,
      retentionMs: 1,
      now: () => now,
    });
    const handle = registry.reserve("a", "pane");
    const effect = vi.fn(() => () => undefined);
    await expect(registry.execute(handle, "a", effect)).rejects.toThrow();
    expect(registry.status(handle)).toEqual({ status: "outcome-unknown" });
    await expect(registry.execute(handle, "a", effect)).rejects.toThrow();
    expect(effect).toHaveBeenCalledTimes(1);
    now = 2;
    expect(() => registry.reserve("b", "pane")).not.toThrow();
  });
  it("runs concurrent submissions once and defensively returns the retained result", async () => {
    const registry = new AutomationOperationRegistry<{ delivered: boolean }>();
    const handle = registry.reserve("validated scope/source/intent", "pane");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const effect = vi.fn(async () => {
      await barrier;
      return { delivered: true };
    });
    const first = registry.execute(handle, "validated scope/source/intent", effect);
    const second = registry.execute(handle, "validated scope/source/intent", effect);
    expect(registry.status(handle)).toEqual({ status: "running" });
    release();
    const result = await first;
    result.delivered = false;
    expect(await second).toEqual({ delivered: true });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(registry.status(handle)).toEqual({ status: "completed", result: { delivered: true } });
  });

  it("never recreates an expired handle even after space has been reused", async () => {
    let now = 0;
    const registry = new AutomationOperationRegistry<number>({
      capacity: 1,
      retentionMs: 10,
      now: () => now,
    });
    const old = registry.reserve("a", "pane");
    const effect = vi.fn(() => 1);
    await registry.execute(old, "a", effect);
    now = 11;
    registry.reserve("b", "pane");
    await expect(registry.execute(old, "a", effect)).rejects.toThrow("unavailable");
    expect(registry.status(old)).toEqual({ status: "outcome-unknown" });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("rejects prior-generation handles and arbitrary caller-minted operation ids", async () => {
    const old = new AutomationOperationRegistry<number>();
    const current = new AutomationOperationRegistry<number>();
    const handle = old.reserve("a", "pane");
    const effect = vi.fn(() => 1);
    await expect(current.execute(handle, "a", effect)).rejects.toThrow("unavailable");
    await expect(old.execute({ ...handle, operationId: "forged" }, "a", effect)).rejects.toThrow(
      "unavailable",
    );
    expect(effect).not.toHaveBeenCalled();
  });

  it("rejects changed scope/source/payload without consuming the original reservation", async () => {
    const registry = new AutomationOperationRegistry<number>();
    const handle = registry.reserve("a", "pane");
    const effect = vi.fn(() => 1);
    await expect(registry.execute(handle, "b", effect)).rejects.toThrow("different intent");
    expect(registry.status(handle)).toEqual({ status: "reserved" });
    await registry.execute(handle, "a", effect);
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("retains active work through expiry, and its result for the whole retention", async () => {
    let now = 0;
    const registry = new AutomationOperationRegistry<number>({
      capacity: 1,
      retentionMs: 1,
      now: () => now,
    });
    let release!: (value: number) => void;
    const effect = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    );
    const handle = registry.reserve("a", "pane");
    const pending = registry.execute(handle, "a", effect);
    await Promise.resolve();
    now = 100;
    expect(() => registry.reserve("b", "pane")).not.toThrow();
    expect(registry.status(handle)).toEqual({ status: "running" });
    release(1);
    await pending;
    await expect(registry.execute(handle, "a", effect)).resolves.toBe(1);
    now = 102;
    await expect(registry.execute(handle, "a", effect)).rejects.toThrow("unavailable");
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("retains ambiguous failures without retrying effects", async () => {
    const registry = new AutomationOperationRegistry<number>();
    const handle = registry.reserve("a", "pane");
    const effect = vi.fn(() => {
      throw new Error("response lost after effect");
    });
    await expect(registry.execute(handle, "a", effect)).rejects.toThrow("response lost");
    await expect(registry.execute(handle, "a", effect)).rejects.toThrow("response lost");
    expect(registry.status(handle)).toEqual({ status: "outcome-unknown" });
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it("does not start a queued effect after disposal", async () => {
    const registry = new AutomationOperationRegistry<number>();
    const handle = registry.reserve("a", "pane");
    const effect = vi.fn(() => 1);
    const pending = registry.execute(handle, "a", effect);
    registry.dispose();
    await expect(pending).rejects.toThrow("unavailable");
    expect(effect).not.toHaveBeenCalled();
    expect(() => registry.reserve("a", "pane")).toThrow("unavailable");
  });

  it("takes new work however many operations have finished", async () => {
    const registry = new AutomationOperationRegistry<number>({
      capacity: AUTOMATION_PANE_CAPACITY,
    });
    const handles = [];
    for (let index = 0; index < AUTOMATION_PANE_CAPACITY * 3; index += 1) {
      const handle = registry.reserve(`${index}`, "pane");
      await registry.execute(handle, `${index}`, () => index);
      handles.push(handle);
    }
    // They are still there to be asked for.
    expect(registry.status(handles[0]!)).toEqual({ status: "completed", result: 0 });
  });

  it("does not let a few frozen panes block the others", () => {
    const registry = new AutomationOperationRegistry<number>();
    for (let pane = 0; pane < 256 / AUTOMATION_PANE_CAPACITY; pane += 1) {
      for (let i = 0; i < AUTOMATION_PANE_CAPACITY; i += 1) registry.reserve("a", `frozen${pane}`);
      expect(() => registry.reserve("a", `frozen${pane}`)).toThrow(AutomationOperationBusyError);
    }
    for (let i = 0; i < AUTOMATION_PANE_GUARANTEE; i += 1) registry.reserve("a", "ok");
    expect(() => registry.reserve("a", "ok")).toThrow(AutomationOperationBusyError);
  });

  it("does not count finished operations, and keeps a limited number of them", async () => {
    const registry = new AutomationOperationRegistry<number>({ capacity: 1, finishedCapacity: 2 });
    const handles = [];
    for (let i = 0; i < 10; i += 1) {
      const handle = registry.reserve("a", "pane");
      handles.push(handle);
      await registry.execute(handle, "a", () => i);
    }
    expect(handles.map((handle) => registry.status(handle).status)).toEqual([
      ...Array(8).fill("outcome-unknown"),
      "completed",
      "completed",
    ]);
  });

  it("gives a handle back after busy, for another whole retention", async () => {
    let now = 0;
    const registry = new AutomationOperationRegistry<number>({ retentionMs: 10, now: () => now });
    const handle = registry.reserve("a", "pane");
    now = 9;
    const busy = () => {
      throw new AutomationOperationBusyError();
    };
    await expect(registry.execute(handle, "a", busy)).rejects.toThrow(AutomationOperationBusyError);
    expect(registry.status(handle)).toEqual({ status: "reserved" });
    now = 18;
    await expect(registry.execute(handle, "a", () => 7)).resolves.toBe(7);
  });
});
