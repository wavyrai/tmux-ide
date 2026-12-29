import { testSessionKeys } from "../../../test-support/session-key.ts";
import { randomUUID } from "node:crypto";
import type { InteractionReceipt, SessionRuntimeSemanticIntent } from "@tmux-ide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testInteractionContext } from "../../../test-support/interaction-evidence.ts";
import { WorkspaceMultiplexerError } from "../../lib/workspace-multiplexer-verbs.ts";
import {
  SESSION_RUNTIME_PANE_OPERATION_CAPACITY,
  SESSION_RUNTIME_PANE_OPERATION_GUARANTEE,
  SESSION_RUNTIME_SESSION_OPERATION_CAPACITY,
  SESSION_RUNTIME_STOP_GRACE_MS,
  SessionSemanticMutationExecutor,
  type SessionRuntimeIntentResult,
} from "./semantic-mutation-executor.ts";

const WORKSPACE = "alpha";
const send = (pane: string): SessionRuntimeSemanticIntent => ({
  verb: "workspace.pane.send",
  workspaceName: WORKSPACE,
  semanticPaneId: pane,
  text: "x",
  submit: false,
  origin: "sdk",
});
const read = (pane: string): SessionRuntimeSemanticIntent => ({
  verb: "workspace.pane.read",
  workspaceName: WORKSPACE,
  semanticPaneId: pane,
  origin: "sdk",
});
const zoom: SessionRuntimeSemanticIntent = {
  verb: "workspace.pane.zoom.toggle",
  workspaceName: WORKSPACE,
  semanticPaneId: "pane.a",
};

function answer(
  operationId: string,
  intent: SessionRuntimeSemanticIntent,
): SessionRuntimeIntentResult {
  const base = { operationId, daemonInstanceId: randomUUID(), workspaceName: WORKSPACE };
  if (intent.verb === "workspace.pane.zoom.toggle")
    return {
      ...base,
      verb: intent.verb,
      outcome: "applied",
      semanticPaneId: intent.semanticPaneId,
      zoomed: true,
    };
  if (intent.verb === "workspace.pane.send")
    return {
      ...base,
      verb: intent.verb,
      outcome: "applied",
      sourceSemanticPaneId: null,
      semanticPaneId: intent.semanticPaneId,
      origin: intent.origin,
      characterCount: 1,
      byteCount: 1,
      submitted: false,
    };
  if (intent.verb === "workspace.pane.read")
    return {
      ...base,
      verb: intent.verb,
      semanticPaneId: intent.semanticPaneId,
      format: "ansi",
      availability: "available",
      text: "",
      byteCount: 0,
      capturedByteCount: 0,
      truncated: false,
    };
  throw new Error("unexpected verb");
}

/** Each started operation stays with tmux until the test ends it. */
function rig(captureInteractionContext = testInteractionContext) {
  const started: string[] = [];
  const calls = new Map<
    string,
    { finish(): void; fail(error: Error): void; signal: AbortSignal; authorize(): void }
  >();
  const receipts: InteractionReceipt[] = [];
  const executor = new SessionSemanticMutationExecutor({
    captureInteractionContext,
    ...testSessionKeys,
    resolveSession: () => "session",
    execute: (operationId, intent, _timing, _execution, authorize, signal) =>
      new Promise((resolve, reject) => {
        const name = names.get(operationId)!;
        started.push(name);
        calls.set(name, {
          finish: () => {
            resolve(answer(operationId, intent));
            if (intent.verb === "workspace.pane.send" || intent.verb === "workspace.pane.read")
              executor.observe({
                operationId,
                workspaceName: WORKSPACE,
                semanticPaneId: intent.semanticPaneId,
                operationKind: intent.verb,
              });
          },
          fail: reject,
          signal: signal!,
          authorize: authorize!,
        });
      }),
    publishReceipt: (input) => {
      const receipt = {
        type: "interaction.receipt",
        sequence: receipts.length + 1,
        ...input,
      } as const;
      receipts.push(receipt);
      return receipt;
    },
  });
  const names = new Map<string, string>();
  const submit = (name: string, intent: SessionRuntimeSemanticIntent) => {
    const operationId = [...names].find(([, known]) => known === name)?.[0] ?? randomUUID();
    names.set(operationId, name);
    const result = executor.submit(operationId, intent, { origin: "sdk" });
    result.catch(() => undefined);
    return result;
  };
  const phases = (name: string) =>
    receipts.filter((r) => names.get(r.operationId) === name).map((r) => r.phase);
  const settle = async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  };
  return { executor, started, calls, submit, phases, settle };
}

const unknown = () => new WorkspaceMultiplexerError("outcome_unknown");

describe("the order of one session", () => {
  it("lets another pane go on while one waits for tmux", async () => {
    const r = rig();
    void r.submit("a1", send("pane.a"));
    void r.submit("a2", read("pane.a"));
    const other = r.submit("b1", read("pane.b"));
    await r.settle();
    expect(r.started).toEqual(["a1", "b1"]);
    r.calls.get("b1")!.finish();
    await expect(other).resolves.toMatchObject({ availability: "available" });
    r.calls.get("a1")!.finish();
    await r.settle();
    expect(r.started).toEqual(["a1", "b1", "a2"]);
  });

  it("keeps another action after all before it and before all after it", async () => {
    const r = rig();
    void r.submit("a1", send("pane.a"));
    void r.submit("b1", send("pane.b"));
    void r.submit("zoom", zoom);
    void r.submit("a2", send("pane.a"));
    void r.submit("c1", send("pane.c"));
    await r.settle();
    r.calls.get("a1")!.finish();
    await r.settle();
    expect(r.started).toEqual(["a1", "b1"]);
    r.calls.get("b1")!.finish();
    await r.settle();
    expect(r.started).toEqual(["a1", "b1", "zoom"]);
    r.calls.get("zoom")!.finish();
    await r.settle();
    expect(r.started).toEqual(["a1", "b1", "zoom", "a2", "c1"]);
  });
});

describe("limits", () => {
  it("refuses a pane that has 64 waiting, without a receipt, and takes the same id later", async () => {
    const r = rig();
    for (let i = 0; i < SESSION_RUNTIME_PANE_OPERATION_CAPACITY; i += 1)
      void r.submit(`a${i}`, send("pane.a"));
    await expect(r.submit("late", send("pane.a"))).rejects.toMatchObject({ outcome: "busy" });
    expect(r.phases("late")).toEqual([]);
    await r.settle();
    r.calls.get("a0")!.finish();
    await r.settle();
    void r.submit("late", send("pane.a"));
    expect(r.phases("late")).toEqual(["accepted"]);
  });

  it("does not let a few frozen panes block the others", async () => {
    const r = rig();
    const panes = SESSION_RUNTIME_SESSION_OPERATION_CAPACITY / 64;
    for (let pane = 0; pane < panes; pane += 1)
      for (let i = 0; i < 64; i += 1) void r.submit(`${pane}.${i}`, send(`pane.frozen${pane}`));
    await expect(r.submit("frozen", send("pane.frozen0"))).rejects.toMatchObject({
      outcome: "busy",
    });
    for (let i = 0; i < SESSION_RUNTIME_PANE_OPERATION_GUARANTEE; i += 1)
      void r.submit(`ok${i}`, send("pane.ok"));
    await expect(r.submit("ok-more", send("pane.ok"))).rejects.toMatchObject({ outcome: "busy" });
    await r.settle();
    expect(r.started).toContain("ok0");
    r.calls.get("ok0")!.finish();
    await expect(r.submit("ok0", send("pane.ok"))).resolves.toBeTruthy();
    // Splits and the like have their own room.
    void r.submit("zoom", zoom);
    expect(r.phases("zoom")).toEqual(["accepted"]);
  });

  it("gives no extra room to a pane that is not known to exist", async () => {
    const r = rig((intent) => {
      const { destination, source } = testInteractionContext(intent);
      const { environmentId, serverScope } = destination;
      return {
        destination: {
          kind: "unresolved-pane",
          environmentId,
          serverScope,
          observationRef: randomUUID(),
        },
        source,
      };
    });
    for (let i = 0; i < SESSION_RUNTIME_SESSION_OPERATION_CAPACITY; i += 1)
      void r.submit(`p${i}`, send(`pane.made-up${i}`));
    expect(r.phases("p255")).toEqual(["accepted"]);
    await expect(r.submit("more", send("pane.made-up"))).rejects.toMatchObject({
      outcome: "busy",
    });
  });

  it("limits the other actions apart from sends and reads", async () => {
    const r = rig();
    for (let i = 0; i < SESSION_RUNTIME_SESSION_OPERATION_CAPACITY; i += 1)
      void r.submit(`z${i}`, zoom);
    await expect(r.submit("more", zoom)).rejects.toMatchObject({ outcome: "busy" });
    void r.submit("send", send("pane.a"));
    expect(r.phases("send")).toEqual(["accepted"]);
  });
});

describe("a send without an answer", () => {
  it("is unknown, never rejected, and a repeated id gets the same without a second send", async () => {
    const r = rig();
    const sent = r.submit("a", send("pane.a"));
    await r.settle();
    r.calls.get("a")!.fail(unknown());
    await expect(sent).rejects.toMatchObject({ outcome: "unknown" });
    expect(r.phases("a")).toEqual(["accepted", "timed-out"]);
    await expect(r.submit("a", send("pane.a"))).rejects.toMatchObject({ outcome: "unknown" });
    expect(r.started).toEqual(["a"]);
  });

  it("is rejected when tmux refused it", async () => {
    const r = rig();
    const sent = r.submit("a", send("pane.a"));
    await r.settle();
    r.calls.get("a")!.fail(new WorkspaceMultiplexerError("mutation_failed"));
    await expect(sent).rejects.toMatchObject({ outcome: "rejected" });
    expect(r.phases("a")).toEqual(["accepted", "rejected"]);
  });
});

describe("a stop", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("refuses what waits, ends reads at once and lets a running send finish", async () => {
    const r = rig();
    const sent = r.submit("send", send("pane.a"));
    const waiting = r.submit("waiting", send("pane.a"));
    const reading = r.submit("read", read("pane.b"));
    await r.settle();
    const stopped = r.executor.dispose();
    expect(r.calls.get("read")!.signal.aborted).toBe(true);
    expect(r.calls.get("send")!.signal.aborted).toBe(false);
    expect(() => r.calls.get("send")!.authorize()).toThrow();
    r.calls.get("read")!.fail(new Error("aborted"));
    r.calls.get("send")!.finish();
    await stopped;
    await expect(sent).resolves.toMatchObject({ outcome: "applied" });
    await expect(waiting).rejects.toMatchObject({ outcome: "rejected" });
    await expect(reading).rejects.toMatchObject({ outcome: "rejected" });
    expect(r.phases("waiting")).toEqual(["accepted", "rejected"]);
    expect(r.started).toEqual(["send", "read"]);
  });

  it("calls a send that tmux still has unknown after the wait", async () => {
    const r = rig();
    const sent = r.submit("send", send("pane.a"));
    await r.settle();
    const stopped = r.executor.dispose();
    const call = r.calls.get("send")!;
    call.signal.addEventListener("abort", () => call.fail(unknown()));
    await vi.advanceTimersByTimeAsync(SESSION_RUNTIME_STOP_GRACE_MS - 1);
    expect(call.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    await expect(sent).rejects.toMatchObject({ outcome: "unknown" });
    expect(r.phases("send")).toEqual(["accepted", "timed-out"]);
  });
});
