import { expect, it, vi } from "vitest";
import { tmuxServerProcesses } from "../lib/tmux-server-process.ts";
import { ServerFleetObserverPool, type FleetPushSource } from "./fleet-push.ts";

it("reports a server as empty once another process has its number (#1124)", async () => {
  // A live process, and tmux's words are those of a slow server.
  const nativeServerIdentity = { pid: String(process.pid), startTime: "1" };
  const isOther = vi.spyOn(tmuxServerProcesses, "isOther").mockResolvedValue(false);
  let read = async () =>
    `alpha\t0\t${process.pid}\t$0\t100\t@1\t%1\t1\t1\tpane.a\twindow.a\tidle:1\tcodex`;
  const scope = {
    serverId: `tmux-server.${"a".repeat(32)}`,
    generation: "00000000-0000-4000-8000-000000000001",
  };
  const onCatalogChanged = vi.fn();
  const reads = vi.fn(() => read());
  const pool = new ServerFleetObserverPool({
    source: () =>
      ({
        owners: {
          list: () => [{ ...scope, label: "Other", state: "online" }],
          current: () => ({ nativeServerIdentity, readFleetFacts: reads }),
        },
        defaultScope: () => null,
      }) as unknown as FleetPushSource,
    callbacks: { onCatalogChanged, onAgentSessionsChanged: vi.fn() },
    observerOptions: { intervalMs: 5, idleIntervalMs: 5, deepIdleIntervalMs: 5 },
  });
  const release = pool.acquire();
  const more = async () => {
    const before = reads.mock.calls.length;
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before + 2));
  };
  try {
    await more();
    expect(isOther).not.toHaveBeenCalled();
    onCatalogChanged.mockClear();
    read = async () => {
      throw new Error("Unix socket authority changed before use");
    };
    await more();
    expect(onCatalogChanged).not.toHaveBeenCalled();
    isOther.mockResolvedValue(true);
    await vi.waitFor(() => expect(onCatalogChanged).toHaveBeenCalledWith(scope));
    expect(isOther).toHaveBeenCalledWith(nativeServerIdentity);
  } finally {
    release();
    isOther.mockRestore();
  }
});
