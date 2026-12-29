import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtyBridgeRegistry, handlePtyWebSocket, shutdownPtyBridges } from "./ws-route.ts";
import {
  PtyBridge,
  TerminalCwdError,
  type PtyBridgeOptions,
  type PtySpawnOptions,
} from "./pty-bridge.ts";

class MockWebSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<{ data: string | Buffer; options?: { binary?: boolean } }> = [];
  closeCount = 0;

  send(data: string | Buffer, options?: { binary?: boolean }): void {
    this.sent.push({ data, options });
  }

  close(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closeCount += 1;
    this.emit("close");
  }

  receive(data: string | Buffer, isBinary = false): void {
    this.emit("message", data, isBinary);
  }

  clientClose(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

class FakeBridge extends EventEmitter {
  cols: number | null = null;
  rows: number | null = null;
  spawnOptions: PtySpawnOptions | null = null;
  running = false;
  writes: Buffer[] = [];
  ended = 0;
  resizeError: Error | null = null;
  pauseCount = 0;
  resumeCount = 0;
  paused = false;
  pendingOutput: Buffer[] = [];
  replay = Buffer.alloc(0);
  cwd: string | null = null;
  spawnCalls: PtySpawnOptions[] = [];
  restartCount = 0;

  spawn(cols: number, rows: number, options?: PtySpawnOptions): void {
    this.cols = cols;
    this.rows = rows;
    this.spawnOptions = options ?? null;
    this.spawnCalls.push(options ?? {});
    this.running = true;
    this.cwd = options?.cwd ?? null;
  }

  restartWith(cols: number, rows: number, options?: PtySpawnOptions): void {
    this.restartCount += 1;
    // Mirror real PtyBridge.restartWith semantics: stop + reset replay,
    // then spawn with the new options.
    this.replay = Buffer.alloc(0);
    this.spawn(cols, rows, options);
  }

  getCwd(): string | null {
    return this.cwd;
  }

  write(bytes: Buffer): void {
    this.writes.push(bytes);
  }

  resize(cols: number, rows: number): void {
    if (this.resizeError) throw this.resizeError;
    this.cols = cols;
    this.rows = rows;
  }

  end(): void {
    this.ended += 1;
    this.running = false;
  }

  pause(): void {
    this.pauseCount += 1;
    this.paused = true;
  }

  resume(): void {
    this.resumeCount += 1;
    this.paused = false;
    if (this.pendingOutput.length === 0) return;
    const pending = Buffer.concat(this.pendingOutput);
    this.pendingOutput = [];
    this.emit("output", pending);
  }

  emitOutput(bytes: Buffer): void {
    this.replay = Buffer.concat([this.replay, bytes]);
    if (this.paused) {
      this.pendingOutput.push(bytes);
      return;
    }
    this.emit("output", bytes);
  }

  getReplayBuffer(): Buffer {
    return this.replay;
  }
}

const bridges: PtyBridge[] = [];

function makeBridge(options: PtyBridgeOptions = {}): PtyBridge {
  const bridge = new PtyBridge({
    shell: "/bin/sh",
    args: ["-i"],
    cwd: process.cwd(),
    coalesceMs: 0,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TERM: "xterm-256color",
    },
    ...options,
  });
  bridges.push(bridge);
  return bridge;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function textFrames(ws: MockWebSocket): string[] {
  return ws.sent.filter((frame) => typeof frame.data === "string").map((frame) => frame.data);
}

function jsonFrames(ws: MockWebSocket): Array<Record<string, unknown>> {
  return textFrames(ws)
    .filter((frame) => frame.startsWith("{"))
    .map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(() => {
  shutdownPtyBridges();
  for (const bridge of bridges.splice(0)) {
    bridge.kill("SIGKILL");
  }
  delete process.env.TMUX_IDE_PTY_BACKPRESSURE_BYTES;
});

describe("handlePtyWebSocket", () => {
  it("parses a valid init frame and spawns the PTY", async () => {
    const ws = new MockWebSocket();
    let bridge: PtyBridge | null = null;
    const connection = handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = makeBridge();
        return bridge;
      },
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));

    await waitFor(() => bridge?.running === true, "PTY spawn");
    expect(connection.getBridge()).toBe(bridge);
    expect(bridge?.cols).toBe(80);
    expect(bridge?.rows).toBe(24);
    expect(jsonFrames(ws).find((frame) => frame.type === "error")).toBeUndefined();
  });

  it("passes init cwd and cmd to the bridge", async () => {
    const ws = new MockWebSocket();
    let bridge: FakeBridge | null = null;
    handlePtyWebSocket(ws, "project-tab", {
      createBridge: () => {
        bridge = new FakeBridge();
        return bridge;
      },
    });

    ws.receive(
      JSON.stringify({
        type: "init",
        cols: 100,
        rows: 30,
        cwd: "/tmp/project-dir",
        cmd: ["tmux-ide"],
      }),
    );

    await waitFor(() => bridge?.running === true, "fake PTY spawn");
    expect(bridge?.cols).toBe(100);
    expect(bridge?.rows).toBe(30);
    expect(bridge?.spawnOptions).toEqual({ cwd: "/tmp/project-dir", cmd: ["tmux-ide"] });
  });

  it("rejects invalid JSON init frames", () => {
    const ws = new MockWebSocket();
    let created = false;
    handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        created = true;
        return makeBridge();
      },
    });

    ws.receive("{bad json");

    expect(created).toBe(false);
    expect(jsonFrames(ws)[0]?.type).toBe("error");
    expect(ws.closeCount).toBe(1);
  });

  it("rejects init frames with missing fields", () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default");

    ws.receive(JSON.stringify({ type: "init", cols: 80 }));

    const [error] = jsonFrames(ws);
    expect(error?.type).toBe("error");
    expect(String(error?.message)).toContain("cols and rows");
    expect(ws.closeCount).toBe(1);
  });

  it("rejects init frames with invalid cwd", () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default");

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cwd: 42 }));

    const [error] = jsonFrames(ws);
    expect(error?.type).toBe("error");
    expect(String(error?.message)).toContain("cwd must be a string");
    expect(ws.closeCount).toBe(1);
  });

  it("rejects init frames with invalid cmd", () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default");

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cmd: [] }));

    const [error] = jsonFrames(ws);
    expect(error?.type).toBe("error");
    expect(String(error?.message)).toContain("cmd must be a non-empty string array");
    expect(ws.closeCount).toBe(1);
  });

  it("rejects input before init", () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default");

    ws.receive("echo too-soon\n");

    const [error] = jsonFrames(ws);
    expect(error?.type).toBe("error");
    expect(String(error?.message)).toContain("init frame required");
    expect(ws.closeCount).toBe(1);
  });

  it("forwards resize controls to the PTY", async () => {
    const ws = new MockWebSocket();
    let bridge: FakeBridge | null = null;
    handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = new FakeBridge();
        return bridge;
      },
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => bridge?.cols === 80 && bridge?.rows === 24, "fake PTY spawn");
    ws.receive(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));

    await waitFor(() => bridge?.cols === 120 && bridge?.rows === 40, "fake PTY resize");
  });

  it("sends an error for invalid resize frames", async () => {
    const ws = new MockWebSocket();
    let bridge: FakeBridge | null = null;
    handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = new FakeBridge();
        return bridge;
      },
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => bridge?.cols === 80 && bridge?.rows === 24, "fake PTY spawn");
    ws.receive(JSON.stringify({ type: "resize", cols: "wide", rows: 40 }));

    const error = jsonFrames(ws).find((frame) => frame.type === "error");
    expect(error?.message).toBe("resize requires positive integer cols and rows");
    expect(ws.closeCount).toBe(1);
  });

  it("forwards text and binary input frames to PTY stdin", async () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default", { createBridge: () => makeBridge() });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    ws.receive("echo ws-text-input\r");
    ws.receive(Buffer.from("echo ws-binary-input\r"), true);

    await waitFor(() => {
      const output = Buffer.concat(
        ws.sent.filter((frame) => Buffer.isBuffer(frame.data)).map((frame) => frame.data as Buffer),
      ).toString("utf8");
      return output.includes("ws-text-input") && output.includes("ws-binary-input");
    }, "PTY output for text and binary input");
  });

  it("forwards PTY output as binary WebSocket frames", async () => {
    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "default", { createBridge: () => makeBridge() });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    ws.receive("echo ws-output\r");

    await waitFor(
      () =>
        ws.sent.some(
          (frame) =>
            Buffer.isBuffer(frame.data) && frame.data.toString("utf8").includes("ws-output"),
        ),
      "binary PTY output",
    );

    expect(ws.sent.some((frame) => Buffer.isBuffer(frame.data) && frame.options?.binary)).toBe(
      true,
    );
  });

  it("pauses bridge output on high WebSocket bufferedAmount and resumes after drain", async () => {
    process.env.TMUX_IDE_PTY_BACKPRESSURE_BYTES = "10";
    const ws = new MockWebSocket();
    let bridge: FakeBridge | null = null;
    handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = new FakeBridge();
        return bridge;
      },
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => bridge?.running === true, "fake PTY spawn");

    ws.bufferedAmount = 11;
    bridge?.emitOutput(Buffer.from("first"));
    bridge?.emitOutput(Buffer.from("second"));

    expect(bridge?.pauseCount).toBeGreaterThan(0);
    expect(
      ws.sent.filter((frame) => Buffer.isBuffer(frame.data)).map((frame) => frame.data),
    ).toEqual([Buffer.from("first")]);

    ws.bufferedAmount = 4;
    await waitFor(() => (bridge?.resumeCount ?? 0) > 0, "bridge resume after drain");

    expect(
      ws.sent.filter((frame) => Buffer.isBuffer(frame.data)).map((frame) => frame.data),
    ).toEqual([Buffer.from("first"), Buffer.from("second")]);
  });

  it("sends an exit frame and closes when the PTY exits", async () => {
    const ws = new MockWebSocket();
    let bridge: PtyBridge | null = null;
    const connection = handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = makeBridge({ shell: "/bin/sleep", args: ["60"] });
        return bridge;
      },
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => connection.getBridge() !== null && bridge?.running === true, "PTY bridge");
    bridge!.kill("SIGTERM");

    await waitFor(() => jsonFrames(ws).some((frame) => frame.type === "exit"), "exit frame");
    const exit = jsonFrames(ws).find((frame) => frame.type === "exit");
    expect(exit?.code).toBeTypeOf("number");
    expect(exit?.signal).toBeTypeOf("number");
    expect(ws.closeCount).toBe(1);
  });

  it("hangs up on the PTY when the WebSocket closes", async () => {
    const ws = new MockWebSocket();
    let bridge: PtyBridge | null = null;
    handlePtyWebSocket(ws, "default", {
      createBridge: () => {
        bridge = makeBridge({
          args: ["-c", "trap 'exit 42' HUP; echo ready; while true; do sleep 1; done"],
        });
        return bridge;
      },
      idleMs: 0,
    });
    let exit: PtyExit | null = null;

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    bridge!.on("exit", (event) => (exit = event));
    await waitFor(() => bridge?.getReplayBuffer().includes("ready") === true, "the shell's trap");
    ws.clientClose();

    await waitFor(() => bridge?.running === false, "PTY hangup exit");
    expect(exit).toEqual({ code: 42, signal: 0 });
  });

  // They ignore SIGTERM, which is all they got before (#1225).
  it.each(["/bin/sh", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell)))(
    "ends an interactive %s on close and on terminal.stop",
    async (shell) => {
      const home = mkdtempSync(join(tmpdir(), "tmux-ide-shell-home-"));
      onTestFinished(() => rmSync(home, { recursive: true, force: true }));
      for (const how of ["close", "stop"]) {
        const registry = new PtyBridgeRegistry();
        const ws = new MockWebSocket();
        // An empty home: no startup files of whoever runs this.
        const env = { PATH: process.env.PATH, HOME: home, TERM: "xterm-256color" };
        const bridge = makeBridge({ shell, args: ["-i"], env });
        handlePtyWebSocket(ws, "default", { registry, createBridge: () => bridge, idleMs: 0 });
        ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
        const { pid } = bridge;
        // It answers, so it is past its start and has its signals set.
        bridge.write("echo rea''dy\n");
        await waitFor(() => bridge.getReplayBuffer().includes("ready"), `${shell} to answer`);
        if (how === "close") ws.clientClose();
        else expect(registry.delete("default")).toBe(true);
        await waitFor(() => !processExists(pid!), `${shell} to end on ${how}`);
      }
    },
    15_000,
  );

  it("kills a process that ignores the hangup", async () => {
    const registry = new PtyBridgeRegistry();
    const bridge = makeBridge({
      args: ["-c", "trap '' HUP TERM; echo ready; while true; do sleep 1; done"],
    });
    registry.acquire("default", () => bridge, {});
    bridge.spawn(80, 24);
    const { pid } = bridge;
    await waitFor(() => bridge.getReplayBuffer().includes("ready"), "the shell's trap");
    registry.delete("default");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(processExists(pid!)).toBe(true);
    await waitFor(() => !processExists(pid!), "SIGKILL");
  });

  it("stops a terminal whose name an earlier terminal had, when that one's exit comes late", async () => {
    const registry = new PtyBridgeRegistry();
    const earlier = new FakeBridge();
    const later = new FakeBridge();
    const first = registry.acquire("tab-1", () => earlier, { idleMs: 0 });
    registry.delete("tab-1");
    const second = registry.acquire("tab-1", () => later, { idleMs: 0 });
    later.spawn(80, 24);

    earlier.emit("exit", { code: 0, signal: 15 });
    expect(registry.peek("tab-1")).toBe(later);
    // Nor does the earlier terminal's client count as the later one's.
    first.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(later.ended).toBe(0);

    second.release();
    await waitFor(() => later.ended > 0, "the later terminal's end");
    expect(later.ended).toBe(1);
  });

  it("reconnects within the idle window, replays buffered output, and continues live output", async () => {
    const registry = new PtyBridgeRegistry();
    const bridge = new FakeBridge();
    const ws1 = new MockWebSocket();
    handlePtyWebSocket(ws1, "tab-1", {
      registry,
      createBridge: () => bridge,
      idleMs: 1000,
    });

    ws1.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => bridge.running === true, "first fake PTY spawn");
    bridge.emitOutput(Buffer.from("before-drop"));
    ws1.clientClose();

    const ws2 = new MockWebSocket();
    handlePtyWebSocket(ws2, "tab-1", {
      registry,
      createBridge: () => {
        throw new Error("should reuse bridge");
      },
      idleMs: 1000,
    });
    ws2.receive(JSON.stringify({ type: "init", cols: 100, rows: 30 }));

    await waitFor(
      () => ws2.sent.some((frame) => Buffer.isBuffer(frame.data)),
      "replay frame on reconnect",
    );
    expect(ws2.sent[0]?.data).toEqual(Buffer.from("before-drop"));
    expect(jsonFrames(ws2).some((frame) => frame.type === "replay-end")).toBe(true);

    bridge.emitOutput(Buffer.from("after-reconnect"));
    await waitFor(
      () =>
        ws2.sent.some(
          (frame) =>
            Buffer.isBuffer(frame.data) && frame.data.toString("utf8") === "after-reconnect",
        ),
      "live frame after reconnect",
    );

    registry.shutdown();
  });

  it("still replays buffered output when reconnect resize fails", async () => {
    const registry = new PtyBridgeRegistry();
    const bridge = new FakeBridge();
    const ws1 = new MockWebSocket();
    handlePtyWebSocket(ws1, "tab-resize-fail", {
      registry,
      createBridge: () => bridge,
      idleMs: 1000,
    });

    ws1.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => bridge.running === true, "first fake PTY spawn");
    bridge.emitOutput(Buffer.from("before-resize-fail"));
    ws1.clientClose();
    bridge.resizeError = new Error("ioctl failed");

    const ws2 = new MockWebSocket();
    handlePtyWebSocket(ws2, "tab-resize-fail", {
      registry,
      createBridge: () => {
        throw new Error("should reuse bridge");
      },
      idleMs: 1000,
    });
    ws2.receive(JSON.stringify({ type: "init", cols: 120, rows: 40 }));

    await waitFor(
      () => jsonFrames(ws2).some((frame) => frame.type === "replay-end"),
      "replay-end after resize failure",
    );
    expect(ws2.sent[0]?.data).toEqual(Buffer.from("before-resize-fail"));
    expect(jsonFrames(ws2).find((frame) => frame.type === "error")).toBeUndefined();

    registry.shutdown();
  });

  it("respawns the bridge when reconnect requests a different cwd", async () => {
    const registry = new PtyBridgeRegistry();
    const bridge = new FakeBridge();
    const ws1 = new MockWebSocket();
    handlePtyWebSocket(ws1, "tab-cwd", {
      registry,
      createBridge: () => bridge,
      idleMs: 1000,
    });

    ws1.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cwd: "/old/dir" }));
    await waitFor(() => bridge.running === true, "first fake PTY spawn");
    expect(bridge.cwd).toBe("/old/dir");
    bridge.emitOutput(Buffer.from("stale-output"));
    ws1.clientClose();

    const ws2 = new MockWebSocket();
    handlePtyWebSocket(ws2, "tab-cwd", {
      registry,
      createBridge: () => {
        throw new Error("should reuse bridge");
      },
      idleMs: 1000,
    });
    ws2.receive(JSON.stringify({ type: "init", cols: 100, rows: 30, cwd: "/new/dir" }));

    await waitFor(() => bridge.restartCount === 1, "bridge restart on cwd change");
    expect(bridge.cwd).toBe("/new/dir");
    expect(bridge.cols).toBe(100);
    expect(bridge.rows).toBe(30);

    // Stale replay must NOT be sent — the prior process is gone.
    const binaryFrames = ws2.sent.filter((frame) => Buffer.isBuffer(frame.data));
    expect(binaryFrames).toEqual([]);
    const replayEnd = jsonFrames(ws2).find((frame) => frame.type === "replay-end");
    expect(replayEnd).toEqual({ type: "replay-end", bytes: 0 });

    registry.shutdown();
  });

  it("keeps the resize+replay path when reconnect cwd matches", async () => {
    const registry = new PtyBridgeRegistry();
    const bridge = new FakeBridge();
    const ws1 = new MockWebSocket();
    handlePtyWebSocket(ws1, "tab-same-cwd", {
      registry,
      createBridge: () => bridge,
      idleMs: 1000,
    });

    ws1.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cwd: "/repos/alpha" }));
    await waitFor(() => bridge.running === true, "first fake PTY spawn");
    bridge.emitOutput(Buffer.from("keep-me"));
    ws1.clientClose();

    const ws2 = new MockWebSocket();
    handlePtyWebSocket(ws2, "tab-same-cwd", {
      registry,
      createBridge: () => {
        throw new Error("should reuse bridge");
      },
      idleMs: 1000,
    });
    ws2.receive(JSON.stringify({ type: "init", cols: 100, rows: 30, cwd: "/repos/alpha" }));

    await waitFor(
      () => ws2.sent.some((frame) => Buffer.isBuffer(frame.data)),
      "replay frame on same-cwd reconnect",
    );
    expect(bridge.restartCount).toBe(0);
    expect(ws2.sent[0]?.data).toEqual(Buffer.from("keep-me"));

    registry.shutdown();
  });

  it("surfaces a typed cwd-not-found error frame when spawn fails on missing cwd", async () => {
    class CwdFailingBridge extends FakeBridge {
      override spawn(cols: number, rows: number, options?: PtySpawnOptions): void {
        // Simulate the real PtyBridge raising TerminalCwdError before
        // any process state changes.
        const cwd = options?.cwd ?? "/missing";
        throw new TerminalCwdError({ cwd, reason: "notFound" });
      }
    }

    const ws = new MockWebSocket();
    handlePtyWebSocket(ws, "tab-bad-cwd", {
      createBridge: () => new CwdFailingBridge(),
    });

    ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cwd: "/missing" }));

    await waitFor(
      () => jsonFrames(ws).some((frame) => frame.type === "error"),
      "typed cwd error frame",
    );
    const errorFrame = jsonFrames(ws).find((frame) => frame.type === "error");
    expect(errorFrame?.reason).toBe("cwd-not-found");
    expect(errorFrame?.cwd).toBe("/missing");
    expect(String(errorFrame?.message)).toContain("/missing");
    expect(ws.closeCount).toBe(1);
  });

  it("surfaces cwd-not-directory and cwd-stat-failed reasons distinctly", async () => {
    const cases: Array<{
      reason: "notDirectory" | "statFailed";
      wire: "cwd-not-directory" | "cwd-stat-failed";
    }> = [
      { reason: "notDirectory", wire: "cwd-not-directory" },
      { reason: "statFailed", wire: "cwd-stat-failed" },
    ];

    for (const { reason, wire } of cases) {
      class CwdFailingBridge extends FakeBridge {
        override spawn(cols: number, rows: number, options?: PtySpawnOptions): void {
          const cwd = options?.cwd ?? "/x";
          throw new TerminalCwdError({ cwd, reason });
        }
      }
      const ws = new MockWebSocket();
      handlePtyWebSocket(ws, `tab-${wire}`, {
        createBridge: () => new CwdFailingBridge(),
      });
      ws.receive(JSON.stringify({ type: "init", cols: 80, rows: 24, cwd: "/somewhere" }));
      await waitFor(
        () => jsonFrames(ws).some((frame) => frame.type === "error"),
        `error frame for ${wire}`,
      );
      const errorFrame = jsonFrames(ws).find((frame) => frame.type === "error");
      expect(errorFrame?.reason).toBe(wire);
      expect(errorFrame?.cwd).toBe("/somewhere");
    }
  });

  it("reconnects after the idle window with a fresh PTY and no replay", async () => {
    const registry = new PtyBridgeRegistry();
    const firstBridge = new FakeBridge();
    const secondBridge = new FakeBridge();
    const ws1 = new MockWebSocket();
    let createCount = 0;
    const createBridge = () => {
      createCount += 1;
      return createCount === 1 ? firstBridge : secondBridge;
    };

    handlePtyWebSocket(ws1, "tab-2", { registry, createBridge, idleMs: 1 });
    ws1.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => firstBridge.running === true, "first fake PTY spawn");
    firstBridge.emitOutput(Buffer.from("old-output"));
    ws1.clientClose();
    await waitFor(() => firstBridge.ended > 0, "idle cleanup");

    const ws2 = new MockWebSocket();
    handlePtyWebSocket(ws2, "tab-2", { registry, createBridge, idleMs: 1 });
    ws2.receive(JSON.stringify({ type: "init", cols: 80, rows: 24 }));
    await waitFor(() => secondBridge.running === true, "fresh fake PTY spawn");

    expect(createCount).toBe(2);
    expect(ws2.sent.filter((frame) => Buffer.isBuffer(frame.data))).toEqual([]);
    expect(jsonFrames(ws2).some((frame) => frame.type === "replay-end")).toBe(false);

    registry.shutdown();
  });
});
