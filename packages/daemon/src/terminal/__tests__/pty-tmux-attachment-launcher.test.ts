import { describe, expect, it, vi } from "vitest";
import type { PtyAdapter, PtyProcess, PtySpawnInput, PtySpawnListeners } from "../PtyAdapter.ts";
import { PtyTmuxAttachmentLauncher } from "../attachments/pty-tmux-attachment-launcher.ts";
import {
  planGroupedTmuxAttachment,
  type GroupedTmuxAttachmentPlan,
} from "../attachments/grouped-tmux.ts";
import {
  planCanonicalTmuxAttachmentClientCommand,
  type TmuxAttachmentClientTransportInput,
  type TmuxAttachmentCommandRunner,
} from "../attachments/tmux-view-executor.ts";
import { MockPtyAdapter, MockPtyProcess } from "./MockPtyAdapter.ts";

const FIRST_ID = "90becb1c-632c-486a-a7f9-3f351874e4af";
const SECOND_ID = "af9d2102-0721-4a99-8798-79a072ae38f6";

function plan(
  attachmentId = FIRST_ID,
  generation = 0,
  viewerMode: GroupedTmuxAttachmentPlan["viewerMode"] = "interactive",
  geometryOwnership: GroupedTmuxAttachmentPlan["geometryOwnership"] = "passive",
) {
  return planGroupedTmuxAttachment({
    attachmentId,
    generation,
    target: { workspaceName: "workspace.alpha", semanticPaneId: "pane.worker" },
    viewerMode,
    geometryOwnership,
    viewport: { cols: 120, rows: 40 },
    source: { sessionId: "$12", windowId: "@34", runtimePaneId: "%56", windowPaneCount: 1 },
  });
}

function input(selectedPlan = plan()): TmuxAttachmentClientTransportInput {
  return {
    operation: "attach",
    identity: {
      attachmentId: selectedPlan.identity.attachmentId,
      generation: selectedPlan.identity.generation,
      viewSessionName: selectedPlan.identity.viewSessionName,
      markerValue: selectedPlan.identity.markerValue,
      expectedSourceSessionId: selectedPlan.identity.durableSource.sessionId,
      expectedViewSessionId: "$90",
      expectedWindowId: selectedPlan.identity.durableSource.windowId,
      expectedPaneId: selectedPlan.identity.durableSource.runtimePaneId,
      expectedWindowPaneCount: 1,
    },
    viewport: { ...selectedPlan.viewport },
    viewerMode: selectedPlan.viewerMode,
    geometryOwnership: selectedPlan.geometryOwnership,
  };
}

class ProofRunner implements TmuxAttachmentCommandRunner {
  readonly calls: string[][] = [];
  response: () => ReturnType<TmuxAttachmentCommandRunner["run"]> = () => ({
    status: "ok",
    stdout: "",
  });

  run(command: Parameters<TmuxAttachmentCommandRunner["run"]>[0]) {
    this.calls.push([...command.argv]);
    return this.response();
  }
}

function launcher(
  adapter: PtyAdapter,
  proofRunner: ProofRunner,
  overrides: Partial<ConstructorParameters<typeof PtyTmuxAttachmentLauncher>[0]> = {},
) {
  return new PtyTmuxAttachmentLauncher({
    socketSelector: { kind: "name", name: "owned-socket" },
    trustedCwd: "/daemon/project",
    tmuxExecutable: "/trusted/bin/tmux",
    ptyAdapter: adapter,
    proofRunner,
    environment: {
      PATH: "/hostile/bin",
      TERM: "screen-256color",
      COLORTERM: "truecolor",
      LANG: "en_US.UTF-8",
      LC_CTYPE: "en_US.UTF-8",
      TMUX: "/tmp/foreign,1,2",
      TMUX_PANE: "%999",
      SECRET_TOKEN: "must-not-cross",
      BAD_LOCALE: "x",
    },
    ...overrides,
  });
}

function proveCurrentAttached(
  proofRunner: ProofRunner,
  adapter: MockPtyAdapter,
  selectedPlan: GroupedTmuxAttachmentPlan,
): void {
  proofRunner.response = () => ({
    status: "ok",
    stdout: `${adapter.lastSpawned()!.pid}\t${selectedPlan.identity.viewSessionName}\n`,
  });
}

describe("PtyTmuxAttachmentLauncher", () => {
  it("rejects nested arbitrary commands before a PTY can spawn", () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const transport = launcher(adapter, proof);
    const canonical = input();
    const hostile = {
      ...canonical,
      command: {
        executable: "tmux",
        argv: ["if-shell", "-F", "-t", "$12:@34.%56", "1", "run-shell 'touch /tmp/not-owned'"],
      },
    } as unknown as TmuxAttachmentClientTransportInput;

    expect(() => transport.beginGuardedAttach(hostile)).toThrow(/invalid/u);
    expect(adapter.spawnCount).toBe(0);
  });

  it("synchronously spawns only daemon-owned tmux argv/cwd/env and proves the exact client", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const selectedPlan = plan();
    proveCurrentAttached(proof, adapter, selectedPlan);
    const transport = launcher(adapter, proof);

    const attempt = transport.beginGuardedAttach(input(selectedPlan));

    expect(adapter.spawnCount).toBe(1);
    const canonical = planCanonicalTmuxAttachmentClientCommand(input(selectedPlan));
    expect(adapter.spawnLog[0]).toEqual({
      shell: "/trusted/bin/tmux",
      args: ["-L", "owned-socket", "-N", "-u", ...canonical.argv],
      cwd: "/daemon/project",
      cols: 120,
      rows: 40,
      env: {
        TERM: "screen-256color",
        COLORTERM: "truecolor",
        LANG: "en_US.UTF-8",
        LC_CTYPE: "en_US.UTF-8",
      },
      name: "screen-256color",
      encoding: null,
    });
    expect(attempt.status).toBe("claimed");
    await expect(attempt.outcome).resolves.toEqual({ status: "executed" });
    expect(adapter.lastSpawned()!.paused).toBe(true);
    // The spawned client is size-passive (m41 attach-2): the embedded attach
    // carries `-f ignore-size` so it never drives the shared window's size.
    expect(adapter.spawnLog[0]!.args.join(" ")).toContain("ignore-size");
    expect(input(selectedPlan).geometryOwnership).toBe("passive");
    // The launch proof no longer gates on single-pane windows.
    expect(proof.calls[0]?.join(" ")).not.toContain("window_panes");
    expect(proof.calls[0]?.slice(0, 2)).toEqual(["-L", "owned-socket"]);
    expect(proof.calls[0]).toContainEqual(
      expect.stringContaining(`=${selectedPlan.identity.viewSessionName}`),
    );
    expect(proof.calls[0]?.join(" ")).toContain(selectedPlan.identity.markerValue);
    transport.disposeAll();
  });

  it("spawns an OWNER without ignore-size, matching the plan the executor checked", async () => {
    /*
     * The launcher is the fourth site that has to agree about this argv (m50.2).
     *
     * The plan builder decides it, the executor's canonical planner rebuilds it,
     * the deep-equality gate compares the two, and THIS is where the result
     * actually becomes a process. A launcher that spawned `-f ignore-size`
     * regardless would pass every plan-level test and still leave the origin
     * window unresizable — the feature silently absent at the only layer that
     * runs.
     */
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const owner = plan(FIRST_ID, 0, "interactive", "owner");
    proveCurrentAttached(proof, adapter, owner);
    const transport = launcher(adapter, proof);

    const attempt = transport.beginGuardedAttach(input(owner));
    expect(attempt.status).toBe("claimed");
    await expect(attempt.outcome).resolves.toEqual({ status: "executed" });

    const spawned = adapter.spawnLog[0]!.args.join(" ");
    expect(spawned).not.toContain("ignore-size");
    expect(spawned).toContain("attach-session");
    // …and it is the very argv the executor's equality gate accepted, not a
    // second construction that merely happens to agree today.
    expect(adapter.spawnLog[0]!.args).toEqual(
      expect.arrayContaining(planCanonicalTmuxAttachmentClientCommand(input(owner)).argv),
    );
    // Ownership comes from the client flag alone: the launcher writes no window
    // state, so a shared session's options are untouched by an owning attach.
    expect(spawned).not.toContain("window-size");
    expect(spawned).not.toContain("resize-window");
    transport.disposeAll();
  });

  it("pins proof execution to the exact resolved binary despite hostile PATH", async () => {
    const adapter = new MockPtyAdapter();
    const selectedPlan = plan();
    const proofCalls: Array<{
      executable: string;
      argv: readonly string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    }> = [];
    const transport = new PtyTmuxAttachmentLauncher({
      socketSelector: { kind: "name", name: "owned-socket" },
      trustedCwd: "/daemon/project",
      tmuxExecutable: "/trusted/bin/tmux",
      ptyAdapter: adapter,
      environment: {
        PATH: "/hostile/bin",
        TERM: "screen-256color",
        TMUX_TMPDIR: "/hostile/socket-root",
        SECRET_TOKEN: "must-not-cross",
      },
      proofCommandExecutor(executable, argv, options) {
        proofCalls.push({
          executable,
          argv: [...argv],
          cwd: options.cwd,
          env: options.env,
          timeoutMs: options.timeoutMs,
        });
        return `${adapter.lastSpawned()!.pid}\t${selectedPlan.identity.viewSessionName}\n`;
      },
    });

    const attempt = transport.beginGuardedAttach(input(selectedPlan));
    await expect(attempt.outcome).resolves.toEqual({ status: "executed" });
    expect(proofCalls).toHaveLength(1);
    expect(proofCalls[0]).toMatchObject({
      executable: "/trusted/bin/tmux",
      cwd: "/daemon/project",
      env: { TERM: "screen-256color" },
      timeoutMs: 2_000,
    });
    expect(proofCalls[0]!.env).not.toHaveProperty("PATH");
    expect(proofCalls[0]!.env).not.toHaveProperty("TMUX_TMPDIR");
    expect(proofCalls[0]!.env).not.toHaveProperty("SECRET_TOKEN");
    expect(proofCalls[0]!.argv.slice(0, 3)).toEqual(["-L", "owned-socket", "-N"]);
    transport.disposeAll();
  });

  it("captures output emitted synchronously inside spawn without losing a byte", async () => {
    class SynchronousOutputAdapter extends MockPtyAdapter {
      override spawnSync(spawnInput: PtySpawnInput, listeners?: PtySpawnListeners): PtyProcess {
        const process = super.spawnSync(spawnInput, listeners) as MockPtyProcess;
        process.pushOutput(Buffer.from([0x00, 0x80, 0xff, 0x41]));
        return process;
      }
    }
    const adapter = new SynchronousOutputAdapter();
    const proof = new ProofRunner();
    const selectedPlan = plan();
    proveCurrentAttached(proof, adapter, selectedPlan);
    const transport = launcher(adapter, proof);
    const attempt = transport.beginGuardedAttach(input(selectedPlan));
    await attempt.outcome;
    const client = transport.claim(attempt)!;
    const output: Buffer[] = [];

    client.onData((data) => output.push(data));

    expect(Buffer.concat(output)).toEqual(Buffer.from([0x00, 0x80, 0xff, 0x41]));
    expect(adapter.lastSpawned()!.paused).toBe(false);
    client.dispose();
  });

  it.each([
    ["bytes", { maxEarlyOutputBytes: 3, maxEarlyOutputFrames: 4 }],
    ["frames", { maxEarlyOutputBytes: 32, maxEarlyOutputFrames: 1 }],
  ])("fails closed when synchronous early output exceeds the %s cap", async (_label, caps) => {
    class OverflowAdapter extends MockPtyAdapter {
      override spawnSync(spawnInput: PtySpawnInput, listeners?: PtySpawnListeners): PtyProcess {
        const process = super.spawnSync(spawnInput, listeners) as MockPtyProcess;
        process.pushOutput("abc");
        process.pushOutput("def");
        return process;
      }
    }
    const adapter = new OverflowAdapter();
    const proof = new ProofRunner();
    const transport = launcher(adapter, proof, caps);

    const attempt = transport.beginGuardedAttach(input());

    await expect(attempt.outcome).resolves.toEqual({ status: "failed" });
    expect(adapter.lastSpawned()!.killed).toBe("SIGTERM");
    expect(transport.claim(attempt)).toBeNull();
  });

  it("gives up the question to tmux when the client ends, and a late proof changes nothing", async () => {
    const adapter = new MockPtyAdapter();
    const selectedPlan = plan();
    let answer = (_: { status: "ok"; stdout: string }) => {};
    let asked: AbortSignal | undefined;
    const schedule = vi.fn(() => () => {});
    const transport = launcher(adapter, new ProofRunner(), {
      schedule,
      proofRunner: {
        run: (_, signal) => {
          asked = signal;
          return new Promise((resolve) => (answer = resolve));
        },
      },
    });
    const attempt = transport.beginGuardedAttach(input(selectedPlan));
    await vi.waitFor(() => expect(asked).toBeDefined());
    const client = adapter.lastSpawned()!;
    client.emitExit({ exitCode: 1, signal: null });
    await expect(attempt.outcome).resolves.toEqual({ status: "failed" });
    expect(asked!.aborted).toBe(true);
    answer({
      status: "ok",
      stdout: `${client.pid}\t${selectedPlan.identity.viewSessionName}\n`,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.claim(attempt)).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("fails closed on synchronous exit and on a bounded readiness timeout", async () => {
    class SynchronousExitAdapter extends MockPtyAdapter {
      override spawnSync(spawnInput: PtySpawnInput, listeners?: PtySpawnListeners): PtyProcess {
        const process = super.spawnSync(spawnInput, listeners) as MockPtyProcess;
        process.emitExit({ exitCode: 1, signal: null });
        return process;
      }
    }
    const exitAdapter = new SynchronousExitAdapter();
    const exitProof = new ProofRunner();
    const exited = launcher(exitAdapter, exitProof).beginGuardedAttach(input());
    await expect(exited.outcome).resolves.toEqual({ status: "failed" });
    expect(exitProof.calls).toHaveLength(0);

    let now = 0;
    const scheduled: Array<() => void> = [];
    const timeoutAdapter = new MockPtyAdapter();
    const timeoutProof = new ProofRunner();
    const timeoutTransport = launcher(timeoutAdapter, timeoutProof, {
      readinessTimeoutMs: 10,
      readinessPollIntervalMs: 1,
      now: () => now,
      schedule: (callback) => {
        scheduled.push(callback);
        return () => undefined;
      },
    });
    const timedOut = timeoutTransport.beginGuardedAttach(input());
    await vi.waitFor(() => expect(scheduled).toHaveLength(1));
    now = 10;
    scheduled.shift()!();
    await expect(timedOut.outcome).resolves.toEqual({ status: "failed" });
    expect(timeoutAdapter.lastSpawned()!.killed).toBe("SIGTERM");
  });

  it("fails closed on proof mismatch or malformed client ownership", async () => {
    const mismatchAdapter = new MockPtyAdapter();
    const mismatchProof = new ProofRunner();
    mismatchProof.response = () => ({
      status: "ok",
      stdout: "__tmux_ide_pty_view_proof_mismatch_v1__\n",
    });
    const mismatchTransport = launcher(mismatchAdapter, mismatchProof);
    const mismatch = mismatchTransport.beginGuardedAttach(input());
    await expect(mismatch.outcome).resolves.toEqual({ status: "view-proof-mismatch" });
    expect(mismatchAdapter.lastSpawned()!.killed).toBe("SIGTERM");

    const malformedAdapter = new MockPtyAdapter();
    const malformedProof = new ProofRunner();
    malformedProof.response = () => ({
      status: "ok",
      stdout: `${malformedAdapter.lastSpawned()!.pid}\twrong-view\n`,
    });
    const malformedTransport = launcher(malformedAdapter, malformedProof);
    const malformed = malformedTransport.beginGuardedAttach(input());
    await expect(malformed.outcome).resolves.toEqual({ status: "failed" });
    expect(malformedAdapter.lastSpawned()!.killed).toBe("SIGTERM");
  });

  it("uses exact generation ownership and permits exactly one claim", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const firstPlan = plan(FIRST_ID, 0);
    proveCurrentAttached(proof, adapter, firstPlan);
    const transport = launcher(adapter, proof);
    const first = transport.beginGuardedAttach(input(firstPlan));
    expect(transport.claim(first)).toBeNull();
    await first.outcome;
    expect(() => transport.beginGuardedAttach(input(firstPlan))).toThrow(/generation/u);
    expect(transport.claim({ ...first, attemptId: SECOND_ID })).toBeNull();
    const claimed = transport.claim(first);
    expect(claimed).not.toBeNull();
    expect(transport.claim(first)).toBeNull();

    const nextPlan = plan(FIRST_ID, 1);
    proveCurrentAttached(proof, adapter, nextPlan);
    const next = transport.beginGuardedAttach(input(nextPlan));
    expect(adapter.spawned[0]!.killed).toBe("SIGTERM");
    await expect(next.outcome).resolves.toEqual({ status: "executed" });
    expect(() => transport.beginGuardedAttach(input(firstPlan))).toThrow(/generation/u);
    transport.disposeAll();
  });

  it("releases registry capacity when a claimed PTY exits without explicit dispose", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const firstPlan = plan(FIRST_ID);
    proveCurrentAttached(proof, adapter, firstPlan);
    const transport = launcher(adapter, proof, { maxOwnedAttempts: 1 });
    const first = transport.beginGuardedAttach(input(firstPlan));
    await first.outcome;
    const firstClient = transport.claim(first)!;
    const exitEvents: Array<{ exitCode: number; signal: number | null }> = [];
    firstClient.onExit((event) => exitEvents.push(event));
    adapter.spawned[0]!.emitExit({ exitCode: 0, signal: null });

    const secondPlan = plan(SECOND_ID);
    proveCurrentAttached(proof, adapter, secondPlan);
    const second = transport.beginGuardedAttach(input(secondPlan));

    await expect(second.outcome).resolves.toEqual({ status: "executed" });
    expect(exitEvents).toEqual([{ exitCode: 0, signal: null }]);
    expect(() => firstClient.resize(90, 30)).not.toThrow();
    transport.disposeAll();
  });

  it("expires a proof-ready attempt that is never claimed and releases capacity", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
    const firstPlan = plan(FIRST_ID);
    proveCurrentAttached(proof, adapter, firstPlan);
    const transport = launcher(adapter, proof, {
      maxOwnedAttempts: 1,
      claimTimeoutMs: 25,
      schedule: (callback, delayMs) => {
        scheduled.push({ callback, delayMs });
        return () => undefined;
      },
    });
    const first = transport.beginGuardedAttach(input(firstPlan));
    await first.outcome;
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.delayMs).toBe(25);

    scheduled.shift()!.callback();
    expect(adapter.spawned[0]!.killed).toBe("SIGTERM");
    expect(transport.claim(first)).toBeNull();

    const secondPlan = plan(SECOND_ID);
    proveCurrentAttached(proof, adapter, secondPlan);
    const second = transport.beginGuardedAttach(input(secondPlan));
    await expect(second.outcome).resolves.toEqual({ status: "executed" });
    transport.disposeAll();
  });

  it("exposes bounded input only to interactive clients and keeps read-only clients passive", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const interactivePlan = plan();
    proveCurrentAttached(proof, adapter, interactivePlan);
    const transport = launcher(adapter, proof);
    const attempt = transport.beginGuardedAttach(input(interactivePlan));
    await attempt.outcome;
    const interactive = transport.claim(attempt)!;
    expect(interactive).not.toHaveProperty("write");
    expect(interactive).not.toHaveProperty("process");
    expect(interactive.boundedInput?.write(Uint8Array.of(0, 0x80, 0xff))).toMatchObject({
      status: "accepted",
      byteLength: 3,
    });
    expect(adapter.lastSpawned()!.writeLog).toHaveLength(0);
    expect(adapter.lastSpawned()!.boundedWriteLog).toEqual([Buffer.from([0, 0x80, 0xff])]);
    interactive.resize(91, 31);
    expect(adapter.lastSpawned()!.resizeLog).toEqual([{ cols: 91, rows: 31 }]);
    interactive.dispose();
    expect(interactive.boundedInput?.snapshot().state).toBe("closed");

    const readOnlyPlan = plan(SECOND_ID, 0, "read-only");
    proveCurrentAttached(proof, adapter, readOnlyPlan);
    const readOnlyAttempt = transport.beginGuardedAttach(input(readOnlyPlan));
    await readOnlyAttempt.outcome;
    const readOnly = transport.claim(readOnlyAttempt)!;
    expect(readOnly.boundedInput).toBeNull();
    expect(() => readOnly.resize(91, 31)).toThrow(/read-only/u);
    expect(adapter.lastSpawned()!.boundedWriteLog).toEqual([]);
    readOnly.dispose();
  });

  it("disposes only the PTY client and never emits a tmux kill-session command", async () => {
    const adapter = new MockPtyAdapter();
    const proof = new ProofRunner();
    const selectedPlan = plan();
    proveCurrentAttached(proof, adapter, selectedPlan);
    const transport = launcher(adapter, proof);
    const attempt = transport.beginGuardedAttach(input(selectedPlan));
    await attempt.outcome;
    const client = transport.claim(attempt)!;

    client.dispose();
    client.dispose();

    expect(adapter.lastSpawned()!.killed).toBe("SIGTERM");
    expect(proof.calls.flat()).not.toContain("kill-session");
  });
});
