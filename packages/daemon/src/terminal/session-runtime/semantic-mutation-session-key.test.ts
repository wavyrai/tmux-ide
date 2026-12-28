import { afterEach, describe, expect, it, vi } from "vitest";
import type { InteractionReceipt, SessionRuntimeSemanticIntent } from "@tmux-ide/contracts";
import {
  SESSION_RUNTIME_LEDGER_CAPACITY,
  SESSION_RUNTIME_SESSION_KEY_TIMEOUT_MS,
  SESSION_RUNTIME_SESSION_OPERATION_CAPACITY,
  SessionSemanticMutationExecutor,
  type SessionRuntimeIntentResult,
} from "./semantic-mutation-executor.ts";
import { readSessionKeys, type SessionKey } from "./session-key.ts";
import { testInteractionContext } from "../../../test-support/interaction-evidence.ts";

const DAEMON = "00000000-0000-4000-8000-00000000000a";
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const key = (name: string) => `live-session.${name}` as SessionKey;
const send = (text: string, workspaceName = "work") =>
  ({
    verb: "workspace.pane.send",
    workspaceName,
    semanticPaneId: "pane.one",
    text,
    submit: true,
    origin: "sdk",
  }) satisfies SessionRuntimeSemanticIntent;
const rename = (name: string, workspaceName = "work") =>
  ({
    verb: "workspace.rename",
    workspaceName,
    scope: "session",
    name,
  }) satisfies SessionRuntimeSemanticIntent;
/** Long enough for all that can go on without tmux. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The real queue on a stand-in tmux, whose steps end when the test says so. */
function rig({ attached = false } = {}) {
  const daemon = { attached };
  const tmux = new Map([["old", key("one")]]);
  const registry = new Map([["work", "old"]]);
  const ran: string[] = [];
  const steps: Array<{ label: string; finish: () => void }> = [];
  const receipts: InteractionReceipt[] = [];
  const findSessionKeys = vi.fn(async (_signal: AbortSignal) => new Map(tmux));
  const executor = new SessionSemanticMutationExecutor({
    captureInteractionContext: testInteractionContext,
    resolveSession: (workspace) => registry.get(workspace) ?? null,
    knownSessionKey: (name) => (daemon.attached ? (tmux.get(name) ?? null) : null),
    findSessionKeys,
    publishReceipt: (input) => {
      const receipt = { type: "interaction.receipt", sequence: receipts.length + 1, ...input };
      receipts.push(receipt as InteractionReceipt);
      return receipt as InteractionReceipt;
    },
    execute: async (operationId, intent) => {
      const label = "text" in intent ? intent.text : intent.verb;
      ran.push(label);
      await new Promise<void>((resolve) => steps.push({ label, finish: resolve }));
      const base = {
        operationId,
        daemonInstanceId: DAEMON,
        workspaceName: intent.workspaceName,
        outcome: "applied" as const,
      };
      if (intent.verb === "workspace.pane.send") {
        const { text, submit, verb, semanticPaneId, origin } = intent;
        const size = { characterCount: text.length, byteCount: text.length };
        queueMicrotask(() =>
          executor.observe({
            operationId,
            workspaceName: intent.workspaceName,
            semanticPaneId,
            operationKind: verb,
          }),
        );
        return {
          ...{ ...base, ...size, verb, semanticPaneId, origin },
          sourceSemanticPaneId: null,
          submitted: submit,
        } as SessionRuntimeIntentResult;
      }
      if (intent.verb === "workspace.rename" && intent.scope === "session") {
        registry.set(intent.workspaceName, intent.name);
        return { ...base, verb: intent.verb, scope: intent.scope, name: intent.name };
      }
      return { ...base, verb: intent.verb } as SessionRuntimeIntentResult;
    },
  });
  const submit = (index: number, intent: SessionRuntimeSemanticIntent) => {
    const result = executor.submit(id(index), intent, { origin: "sdk" });
    result.catch(() => undefined);
    return result;
  };
  /** Ends one step after another until nothing runs any more. */
  const finishAll = async () => {
    for (await settle(); steps.length > 0; await settle()) steps.shift()!.finish();
  };
  return {
    executor,
    daemon,
    tmux,
    registry,
    ran,
    steps,
    receipts,
    findSessionKeys,
    submit,
    finishAll,
  };
}

afterEach(() => vi.useRealTimers());

describe.each([{ attached: true }, { attached: false }])(
  "the queue of a renamed session, daemon attached: $attached",
  ({ attached }) => {
    it("keeps the order over a rename in the app, and answers a repeated id without a send", async () => {
      const r = rig({ attached });
      const first = r.submit(0, send("0"));
      await settle();
      void r.submit(9, rename("new"));
      await settle();
      r.steps.shift()!.finish();
      await settle();
      expect(r.ran).toEqual(["0", "workspace.rename"]);
      // tmux has the new name already; the registry follows when the action ends.
      r.tmux.delete("old");
      r.tmux.set("new", key("one"));
      for (const n of [1, 2, 3]) void r.submit(n, send(String(n)));
      await settle();
      r.steps.shift()!.finish();
      await settle();
      expect(r.registry.get("work")).toBe("new");
      void r.submit(4, send("4"));
      const again = r.submit(0, send("0"));
      await r.finishAll();
      expect(r.ran).toEqual(["0", "workspace.rename", "1", "2", "3", "4"]);
      expect(await first).toMatchObject({ outcome: "applied" });
      expect(await again).toMatchObject({ outcome: "replayed" });
    });

    it("lets go of the renamed session when the workspace gets another one", async () => {
      const r = rig({ attached });
      void r.submit(1, rename("new"));
      await r.finishAll();
      r.tmux.set("old", key("two"));
      r.tmux.set("new", key("one"));
      void r.submit(2, send("2"));
      await settle();
      r.registry.set("work", "old");
      void r.submit(3, send("3"));
      await settle();
      expect(r.ran).toEqual(["workspace.rename", "2", "3"]);
      await r.finishAll();
    });

    it("keeps the order over a rename in tmux, also for who uses the new name", async () => {
      const r = rig({ attached });
      for (const n of [1, 2, 3]) void r.submit(n, send(String(n)));
      await settle();
      r.tmux.delete("old");
      r.tmux.set("new", key("one"));
      r.registry.set("new-work", "new");
      void r.submit(4, send("4", "new-work"));
      await settle();
      expect(r.ran).toEqual(["1"]);
      await r.finishAll();
      expect(r.ran).toEqual(["1", "2", "3", "4"]);
    });

    it("shares nothing with a new session on the old name, and never repeats an id there", async () => {
      const r = rig({ attached });
      const first = r.submit(1, send("1"));
      void r.submit(2, send("2"));
      await settle();
      r.tmux.set("old", key("two"));
      r.tmux.set("new", key("one"));
      // Not behind the waiting ones of the renamed session.
      const fresh = r.submit(3, send("3"));
      const repeated = r.submit(1, send("1"));
      await settle();
      expect(r.ran).toEqual(["1", "3"]);
      await r.finishAll();
      expect(r.ran).toEqual(["1", "3", "2"]);
      expect(await repeated).toEqual(await first);
      expect(await fresh).toMatchObject({ outcome: "applied" });
    });
  },
);

it("tells a restarted server's $0 from the one before it, on the same socket", async () => {
  const server = (pid: number, created: number) =>
    readSessionKeys(
      async () => `${pid}\t$0\t${created}\told\n${pid}\t$1\t${created}\ta\tb: c\n`,
      new AbortController().signal,
    );
  const before = await server(100, 1_700_000_000);
  const sameSecond = await server(101, 1_700_000_000);
  expect([...before.keys()]).toEqual(["old", "a\tb: c"]);
  expect(await server(100, 1_700_000_000)).toEqual(before);
  expect(sameSecond.get("old")).not.toBe(before.get("old"));

  const r = rig();
  r.tmux.set("old", before.get("old")!);
  void r.submit(1, send("1"));
  await settle();
  // The first one still waits for the server that is gone.
  r.tmux.set("old", sameSecond.get("old")!);
  void r.submit(2, send("2"));
  await settle();
  expect(r.ran).toEqual(["1", "2"]);
  await r.finishAll();
});

describe("an action whose session is not known yet", () => {
  it("is refused in time when tmux doesn't answer, with nothing done and the id still free", async () => {
    vi.useFakeTimers();
    const r = rig();
    let signal!: AbortSignal;
    r.findSessionKeys.mockImplementationOnce((given) => {
      signal = given;
      return new Promise(() => undefined);
    });
    const refused = r.submit(1, send("1"));
    const next = r.submit(2, send("2"));
    await vi.advanceTimersByTimeAsync(SESSION_RUNTIME_SESSION_KEY_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    vi.useRealTimers();
    await expect(refused).rejects.toMatchObject({
      outcome: "busy",
      message: "tmux did not say which session this is; nothing was done",
    });
    expect(r.receipts.filter((receipt) => receipt.operationId === id(1))).toEqual([]);
    // The next one asks again, and now tmux answers.
    await r.finishAll();
    expect(await next).toMatchObject({ outcome: "applied" });
    expect(r.ran).toEqual(["2"]);

    const later = r.submit(1, send("1"));
    await r.finishAll();
    expect(await later).toMatchObject({ outcome: "applied" });
  });

  it("asks tmux once for all that wait, and keeps their order with those that come later", async () => {
    const r = rig();
    let answer!: () => void;
    r.findSessionKeys.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(new Map(r.tmux)))),
    );
    void r.submit(1, send("1"));
    await settle();
    // From here on the daemon is attached, and knows the session without asking.
    r.daemon.attached = true;
    for (const n of [2, 3]) void r.submit(n, send(String(n)));
    await settle();
    expect(r.ran).toEqual([]);
    answer();
    await r.finishAll();
    expect(r.ran).toEqual(["1", "2", "3"]);
    expect(r.findSessionKeys).toHaveBeenCalledTimes(2);
  });

  it("holds up a known session behind it, which a rename meanwhile doesn't lose", async () => {
    const r = rig();
    r.tmux.set("idle", key("two"));
    r.registry.set("idle-work", "idle");
    let answer!: () => void;
    r.findSessionKeys.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(new Map(r.tmux)))),
    );
    void r.submit(1, send("1", "idle-work"));
    r.daemon.attached = true;
    const known = r.submit(2, send("2"));
    r.tmux.delete("old");
    r.tmux.set("new", key("one"));
    r.registry.set("work", "new");
    await settle();
    expect(r.ran).toEqual([]);
    answer();
    await r.finishAll();
    expect(r.ran).toEqual(["1", "2"]);
    expect(await known).toMatchObject({ outcome: "applied" });
  });

  it("is refused when too many wait already", async () => {
    const r = rig();
    r.findSessionKeys.mockImplementation(() => new Promise(() => undefined));
    for (let n = 1; n <= SESSION_RUNTIME_SESSION_OPERATION_CAPACITY; n += 1)
      void r.submit(n, send(String(n)));
    await expect(r.submit(999, send("999"))).rejects.toMatchObject({
      outcome: "busy",
      message: "Too many actions are waiting for tmux; nothing was done",
    });
    await r.executor.dispose();
  });

  it("can run under the same id once the workspace has a session", async () => {
    const r = rig({ attached: true });
    r.registry.delete("work");
    await expect(r.submit(1, send("1"))).rejects.toThrow("Workspace work has no live tmux session");
    r.registry.set("work", "old");
    const again = r.submit(1, send("1"));
    await r.finishAll();
    expect(await again).toMatchObject({ outcome: "applied" });
    expect(r.ran).toEqual(["1"]);
  });

  it("is refused when tmux has no such session, and when the daemon stops", async () => {
    const r = rig();
    r.tmux.clear();
    await expect(r.submit(1, send("1"))).rejects.toThrow("Workspace work has no live tmux session");
    r.findSessionKeys.mockImplementationOnce(() => new Promise(() => undefined));
    const waiting = r.submit(2, send("2"));
    let ended = false;
    void waiting.catch(() => (ended = true));
    await settle();
    await r.executor.dispose();
    await settle();
    expect(ended).toBe(true);
    await expect(waiting).rejects.toThrow("The daemon stopped; nothing was done");
    expect(r.ran).toEqual([]);
  });
});

it("closes a session from the fleet behind its waiting sends, by the id in the request", async () => {
  const live = `live-session.${"a".repeat(20)}` as SessionKey;
  const r = rig({ attached: true });
  r.tmux.set("old", live);
  void r.submit(1, send("1"));
  await settle();
  r.tmux.delete("old");
  void r.submit(2, {
    verb: "workspace.session.kill",
    workspaceName: "work",
    fleetTarget: { daemonInstanceId: DAEMON, liveSessionId: live, sessionName: "renamed" },
  });
  await settle();
  expect(r.ran).toEqual(["1"]);
  await r.finishAll();
  expect(r.ran).toEqual(["1", "workspace.session.kill"]);
});

it("remembers a limited number of sessions, and always one whose action still runs", async () => {
  const r = rig({ attached: true });
  const running = r.submit(0, send("running"));
  await settle();
  const slow = r.steps.shift()!;
  for (let n = 1; n <= SESSION_RUNTIME_LEDGER_CAPACITY + 10; n += 1) {
    r.tmux.set(`session-${n}`, key(`${n}`));
    r.registry.set(`work-${n}`, `session-${n}`);
    void r.submit(n, send(String(n), `work-${n}`));
    await r.finishAll();
  }
  // One action each: the running one, and the settled ones of the latest sessions.
  expect(r.executor.metrics().ledgerEntries).toBe(SESSION_RUNTIME_LEDGER_CAPACITY);
  const repeated = r.submit(0, send("running"));
  slow.finish();
  await r.finishAll();
  expect(await repeated).toEqual(await running);
  expect(r.ran.filter((label) => label === "running")).toHaveLength(1);
});
