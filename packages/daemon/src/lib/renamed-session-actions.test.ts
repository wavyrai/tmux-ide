import type { WorkspaceMultiplexerMutationRequest } from "@tmux-ide/contracts";
import { expect, it, vi } from "vitest";
import { TmuxReadStopped } from "./bounded-tmux-read.ts";
import { withSessionNames } from "./renamed-session-actions.ts";
import { WorkspaceMultiplexerError } from "./workspace-multiplexer-verbs.ts";

const request = (intent: object) =>
  ({
    operationId: "op",
    expectedDaemonInstanceId: "daemon",
    intent: { workspaceName: "work", ...intent },
  }) as unknown as WorkspaceMultiplexerMutationRequest;
const RENAME = request({ verb: "workspace.rename", scope: "session", name: "later" });
const CLOSE = request({ verb: "workspace.session.kill" });
const CLOSE_BY_ID = request({ verb: "workspace.session.kill", fleetTarget: {} });
const ZOOM = request({ verb: "workspace.pane.zoom.toggle" });

function rig() {
  const steps: string[] = [];
  const mutate = vi.fn(async ({ intent }: WorkspaceMultiplexerMutationRequest) => {
    steps.push(intent.verb);
    return {} as never;
  });
  const read = vi.fn(async () => void steps.push("read"));
  return { steps, mutate, read, act: withSessionNames(mutate, read) };
}

it("reads the names before it closes or renames a session, and not before the rest", async () => {
  const { steps, act } = rig();
  for (const action of [CLOSE, RENAME, ZOOM, CLOSE_BY_ID]) await act(action);
  expect(steps).toEqual([
    ...["read", "workspace.session.kill", "read", "workspace.rename"],
    ...["workspace.pane.zoom.toggle", "workspace.session.kill"],
  ]);
});

it("does nothing when tmux doesn't say the names", async () => {
  const { read, mutate, act } = rig();
  read.mockRejectedValueOnce(new Error("timed out"));
  await expect(act(CLOSE)).rejects.toMatchObject({ code: "workspace_unavailable" });
  read.mockRejectedValueOnce(new TmuxReadStopped());
  await expect(act(CLOSE)).rejects.toMatchObject({ code: "busy" });
  expect(mutate).not.toHaveBeenCalled();
});

it("reads them before any action after a rename without an answer, until tmux answers", async () => {
  const { read, mutate, act } = rig();
  mutate.mockRejectedValueOnce(new WorkspaceMultiplexerError("mutation_unverified"));
  await expect(act(RENAME)).rejects.toThrow();
  read.mockClear();
  read.mockRejectedValueOnce(new Error("timed out"));
  await expect(act(ZOOM)).rejects.toMatchObject({ code: "workspace_unavailable" });
  await act(ZOOM);
  expect(read).toHaveBeenCalledTimes(2);
  await act(ZOOM);
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not doubt the names after a rename that was refused", async () => {
  const { read, mutate, act } = rig();
  mutate.mockRejectedValueOnce(new WorkspaceMultiplexerError("mutation_failed"));
  await expect(act(RENAME)).rejects.toThrow();
  read.mockClear();
  await act(ZOOM);
  expect(read).not.toHaveBeenCalled();
});
