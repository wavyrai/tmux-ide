import { expect, it, vi } from "vitest";
import { PaneCommandRefused, type PaneCommand } from "./pane-tmux.ts";
import type { OwnerInteractionObservation } from "./owner-interaction-observation.ts";
import type { AuthoredNativeCommandRequest } from "./workspace-multiplexer-verbs.ts";
import { createAuthoredNativeCommandRunner } from "./authored-native-command-runner.ts";
const id = "00000000-0000-4000-8000-000000000001";
const scope = { serverId: `tmux-server.${"a".repeat(32)}`, generation: id };
const identity = { schemaVersion: 2, type: "identity", serverEpoch: id, connectionId: "7" };
const ack = {
  schemaVersion: 2,
  type: "operation-identity",
  serverEpoch: id,
  connectionId: "7",
  wrapperCommandId: "8",
  operationId: id,
};
const prefix = `${JSON.stringify(identity)}\n${JSON.stringify(ack)}\n`;
function rig(canDispatch?: () => boolean) {
  const observer = {
    ownedOperationTransport: true,
    ownedOperationEpochGuard: true,
    ownedOperationPaneGuard: true,
    nativeServerEpoch: id,
    admitOwnedOperation: vi.fn(() => ({ operationId: id })),
    registerOwnedConnection: vi.fn(() => ({ bindingId: id })),
    acknowledgeOwnedOperation: vi.fn(),
    closeOwnedConnection: vi.fn(),
    noteOwnedOperationUncertainty: vi.fn(),
    cancelUndispatchedOwnedOperation: vi.fn(),
    abandonUnacknowledgedOwnedOperation: vi.fn(),
  };
  const runTmux = vi.fn(async (_command: PaneCommand) => prefix + "terminal\n\n");
  const run = createAuthoredNativeCommandRunner({
    canDispatch,
    environmentId: id,
    serverScope: scope,
    observation: () => observer as unknown as OwnerInteractionObservation,
    tmux: { run: runTmux, listPanes: vi.fn() },
  });
  const request: AuthoredNativeCommandRequest = {
    operationId: id,
    targetPaneId: "%0",
    targetBirthId: "1",
    expectedKinds: ["capture-pane"],
    commands: [["capture-pane", "-p", "-t", "%0"]],
    context: {
      executionId: id,
      authoredReceiptAdmissionSequence: 1,
      origin: "sdk",
      interactionContext: {
        destination: {
          kind: "pane",
          environmentId: id,
          serverScope: scope,
          workspaceName: "w",
          semanticPaneId: "pane.one",
          paneLifetimeId: id,
        },
        source: null,
      },
    },
  };
  return { observer, runTmux, run, request };
}
it("dispatches identity and strict wrapper on one connection and preserves captured text", async () => {
  const r = rig();
  await expect(r.run(r.request)).resolves.toEqual({ output: "terminal\n\n" });
  expect(r.runTmux).toHaveBeenCalledTimes(1);
  const command = r.runTmux.mock.calls[0]![0];
  expect(command).toMatchObject({ paneId: "%0", ordered: true });
  expect(command.commands[0]).toEqual(["tmux-ide-events", "-i"]);
  expect(command.commands[1]!.slice(0, 9)).toEqual([
    "tmux-ide-run",
    "-I",
    "-E",
    id,
    "-t",
    "%0",
    "-B",
    "1",
    "-O",
  ]);
  expect(r.observer.registerOwnedConnection).toHaveBeenCalledWith(identity, "authored");
  expect(r.observer.acknowledgeOwnedOperation).toHaveBeenCalledWith(
    { operationId: id },
    { bindingId: id },
    ack,
  );
  expect(r.observer.closeOwnedConnection).toHaveBeenCalledTimes(1);
});
it("falls back only before dispatch if capability or native birth is unavailable", async () => {
  const r = rig();
  r.observer.ownedOperationTransport = false;
  await expect(r.run(r.request)).resolves.toBeNull();
  r.observer.ownedOperationTransport = true;
  r.observer.ownedOperationPaneGuard = false;
  await expect(r.run(r.request)).resolves.toBeNull();
  r.observer.ownedOperationPaneGuard = true;
  await expect(r.run({ ...r.request, targetBirthId: "0" })).resolves.toBeNull();
  expect(r.runTmux).not.toHaveBeenCalled();
});
it("keeps partial failure acknowledgement but never retries or substitutes success", async () => {
  const r = rig();
  const failure = new Error("command failed", {
    cause: { stdout: Buffer.from(prefix + "private capture tail") },
  });
  r.runTmux.mockImplementation(async () => {
    throw failure;
  });
  await expect(r.run(r.request)).rejects.toThrow(failure);
  expect(r.runTmux).toHaveBeenCalledTimes(1);
  expect(r.observer.acknowledgeOwnedOperation).toHaveBeenCalledTimes(1);
  expect(r.observer.closeOwnedConnection).toHaveBeenCalledTimes(1);
});
it("metadata consumer failure cannot invalidate a decoded snapshot", async () => {
  const r = rig();
  r.observer.acknowledgeOwnedOperation.mockImplementation(() => {
    throw new Error("metadata failed");
  });
  await expect(r.run(r.request)).resolves.toEqual({ output: "terminal\n\n" });
  expect(r.observer.closeOwnedConnection).toHaveBeenCalledTimes(1);
});
it("malformed prefixes cannot escape as snapshot text or encourage resending input", async () => {
  const r = rig();
  r.runTmux.mockResolvedValue("private invalid prefix\n");
  await expect(r.run(r.request)).rejects.toThrow(
    "Native pane snapshot acknowledgement unavailable",
  );
  await expect(
    r.run({
      ...r.request,
      expectedKinds: ["send-keys"],
      commands: [["send-keys", "-l", "--", ";"]],
    }),
  ).resolves.toEqual({ output: "" });
  expect(r.observer.acknowledgeOwnedOperation).not.toHaveBeenCalled();
  expect(r.runTmux).toHaveBeenCalledTimes(2);
  expect(r.observer.noteOwnedOperationUncertainty).toHaveBeenCalledTimes(2);
});

it("reports missing failure proof without changing or replaying the original error", async () => {
  const r = rig();
  const failure = new Error("connection lost");
  r.runTmux.mockImplementation(async () => {
    throw failure;
  });
  r.observer.noteOwnedOperationUncertainty.mockImplementation(() => {
    throw new Error("status unavailable");
  });
  await expect(r.run(r.request)).rejects.toThrow(failure);
  expect(r.runTmux).toHaveBeenCalledTimes(1);
  expect(r.observer.noteOwnedOperationUncertainty).toHaveBeenCalledOnce();
});

it("preserves an active outer session fence by declining native dispatch before admission", async () => {
  const r = rig(() => false);
  await expect(r.run(r.request)).resolves.toBeNull();
  expect(r.observer.admitOwnedOperation).not.toHaveBeenCalled();
  expect(r.runTmux).not.toHaveBeenCalled();
});

it("gives the permit back at once when no reply will come", async () => {
  // tmux did nothing: the operation never started.
  const refused = rig();
  refused.runTmux.mockRejectedValue(new PaneCommandRefused("out-of-order"));
  await expect(refused.run(refused.request)).rejects.toThrow(PaneCommandRefused);
  expect(refused.observer.cancelUndispatchedOwnedOperation).toHaveBeenCalledOnce();
  expect(refused.observer.abandonUnacknowledgedOwnedOperation).not.toHaveBeenCalled();
  // No answer: it may have run.
  const lost = rig();
  lost.runTmux.mockRejectedValue(new Error("deadline"));
  await expect(lost.run(lost.request)).rejects.toThrow("deadline");
  expect(lost.observer.abandonUnacknowledgedOwnedOperation).toHaveBeenCalledOnce();
  expect(lost.observer.cancelUndispatchedOwnedOperation).not.toHaveBeenCalled();
});

it("keeps the proof of a plan of which only the start ran", async () => {
  const r = rig();
  r.runTmux.mockRejectedValue(
    new PaneCommandRefused("not-delivered", {
      cause: Object.assign(new Error("can't find pane: %0"), { stdout: prefix }),
    }),
  );
  await expect(r.run(r.request)).rejects.toThrow(PaneCommandRefused);
  expect(r.observer.acknowledgeOwnedOperation).toHaveBeenCalledOnce();
  expect(r.observer.cancelUndispatchedOwnedOperation).not.toHaveBeenCalled();
});
