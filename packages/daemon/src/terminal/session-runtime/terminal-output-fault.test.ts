import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@tmux-ide/xterm-headless";
import type {
  CanonicalTerminalReplicaUpdate,
  SessionRuntimeGeneration,
  TerminalDeliveryServerMessage,
  TerminalReplicaRow,
} from "@tmux-ide/contracts";
import { applyTerminalReplicaUpdate, blankTerminalReplicaSnapshot } from "@tmux-ide/core";
import { getLogBuffer } from "../../lib/log.ts";
import { ControlModeOwnershipRegistry } from "../mirror/control-mode-ownership.ts";
import { MirrorService } from "../mirror/mirror-service.ts";
import { OwnedSnapshotChannel } from "../mirror/__tests__/owned-snapshot-channel.ts";
import { FIXTURE, fixtureAutoReply, fixtureState } from "../mirror/__tests__/simulated-channel.ts";
import { PaneOutputFaults, paneOutputFaultOrigin } from "./pane-output-fault.ts";
import { SessionRuntimeRegistry } from "./registry.ts";
import { SYSTEM_SESSION_RUNTIME_SCHEDULER } from "./runtime-scheduler.ts";
import { TerminalReplicaInterpreter } from "./terminal-replica-interpreter.ts";
import { XtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const generation = "00000000-0000-4000-8000-000000000001" as SessionRuntimeGeneration;
const encode = (text: string) => new TextEncoder().encode(text);
const rowText = (row: TerminalReplicaRow) =>
  row.cells
    .map((cell) => (cell.width === 0 ? "" : cell.grapheme || " "))
    .join("")
    .trimEnd();

/** The parser throws on this output, as a bug in it would, quoting pane text. */
const POISON = "POISON-SECRET";
function poisonParser(): void {
  const write = Terminal.prototype.write;
  vi.spyOn(Terminal.prototype, "write").mockImplementation(function (this: Terminal, data, done) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (text.includes(POISON)) throw new TypeError(`Cannot parse ${text}`);
    write.call(this, data, done);
  });
}

afterEach(() => vi.restoreAllMocks());

describe("output that broke the terminal model (expected text is capture-pane's)", () => {
  async function replay(cols: number, rows: number, text: string) {
    const interpreter = new TerminalReplicaInterpreter({
      generation,
      workspaceName: "workspace",
      semanticPaneId: "pane",
      incarnation: `${generation}:0`,
      cols,
      rows,
      scrollback: 100,
      clipboardSink: { publish() {} } as never,
    });
    try {
      interpreter.prioritizeNextWrite();
      await interpreter.enqueue({ type: "write", data: encode(text) });
      const { history, grid } = interpreter.currentSnapshot();
      return { history: history.map(rowText), grid: grid.map(rowText) };
    } finally {
      await interpreter.enqueue({ type: "close", reason: "pane-closed" });
    }
  }

  it("erase above with a full bottom row and no history", async () => {
    expect(await replay(2, 1, "ab\x1b[1J")).toEqual({ history: [], grid: [""] });
    expect(await replay(4, 2, "x\x1b[2;1Habcd\x1b[1J")).toEqual({ history: [], grid: ["", ""] });
  });

  it.each([
    ["insert inside a wide character", 5, "界\b\x1b[@", "界"],
    ["zero-width space at column 0", 5, "\u200bab", "ab"],
    ["combining mark at column 0", 5, "\u0301ab", "ab"],
    ["zero-width after a cursor move", 5, "ab\x1b[1;2H\u0301", "a\u0301b"],
    ["dropped wide character without autowrap", 4, "\x1b[?7lmb界界p", "mb p"],
  ])("%s", async (_name, cols, text, row) => {
    expect((await replay(cols, 1, text)).grid).toEqual([row]);
  });

  it("a region below the first row scrolls into history", async () => {
    const lines = "1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8";
    expect(await replay(4, 4, `${lines}\x1b[2;3r\x1b[3;1HA\r\nB\r\nC`)).toEqual({
      history: ["1", "2", "3", "4", "6", "A"],
      grid: ["5", "B", "C", "8"],
    });
    expect((await replay(4, 4, `${lines}\x1b[2;3r\x1b[2S`)).history).toEqual([..."1234", ..."67"]);
  });
});

describe("resizes the parser itself applies", () => {
  it("an alternate screen opened after a shrink gets no scrollback", async () => {
    const parser = new XtermTerminalInterpreterBackend({ cols: 4, rows: 6, scrollback: 50 });
    parser.resize(4, 2);
    await parser.write(encode("\x1b[?1049h1\r\n2\r\n3\r\n4"));
    parser.resize(4, 6);
    await parser.write(encode("\x1b[HX"));
    const { grid } = parser.project(blankTerminalReplicaSnapshot(4, 6));
    expect(grid.map(rowText).filter((row) => row.includes("X"))).toHaveLength(1);
    parser.dispose();
  });
});

describe("a parser exception", () => {
  const backend = () => new XtermTerminalInterpreterBackend({ cols: 4, rows: 2, scrollback: 10 });

  it.each([false, true])("rejects the write (prioritized: %s)", async (prioritized) => {
    poisonParser();
    const parser = backend();
    if (prioritized) parser.prioritizeNextWrite();
    await expect(parser.write(encode(POISON))).rejects.toThrow(TypeError);
    // Its state is unknown now: nothing may be parsed on top of it.
    await expect(parser.write(encode("more"))).rejects.toThrow(TypeError);
    parser.dispose();
  });

  it("rejects the write when an event listener of ours throws", async () => {
    // Our scroll listener reads the active buffer; xterm would rethrow what a
    // listener throws from a timer, where it ends the daemon.
    let broken = false;
    const { get } = Object.getOwnPropertyDescriptor(Terminal.prototype, "buffer")!;
    vi.spyOn(Terminal.prototype, "buffer", "get").mockImplementation(function (this: Terminal) {
      const buffer = get!.call(this) as Terminal["buffer"];
      return {
        get active() {
          if (broken) throw new RangeError("listener");
          return buffer.active;
        },
        normal: buffer.normal,
        alternate: buffer.alternate,
        onBufferChange: buffer.onBufferChange,
      };
    });
    const parser = backend();
    broken = true;
    await expect(parser.write(encode("1\r\n2\r\n3\r\n4"))).rejects.toThrow(RangeError);
    parser.dispose();
  });

  it("reaches the owner from the synchronized-output recovery, which nobody awaits", async () => {
    const onFault = vi.fn();
    const interpreter = new TerminalReplicaInterpreter({
      generation,
      workspaceName: "workspace",
      semanticPaneId: "pane",
      incarnation: `${generation}:0`,
      cols: 4,
      rows: 1,
      scrollback: 10,
      clipboardSink: { publish() {} } as never,
      onFault,
    });
    // The program never ends its synchronized update.
    await interpreter.enqueue({ type: "write", data: encode("\x1b[?2026hab") });
    vi.spyOn(XtermTerminalInterpreterBackend.prototype, "project").mockImplementation(() => {
      throw new RangeError("projection");
    });
    await vi.waitFor(() => expect(onFault).toHaveBeenCalledWith(expect.any(RangeError)));
  });

  it("keeps the order of writes", async () => {
    const parser = backend();
    const writes = ["a", "b", "c"].map((text, index) => {
      if (index === 1) parser.prioritizeNextWrite();
      return parser.write(encode(text));
    });
    await Promise.all(writes);
    const { grid } = parser.project(blankTerminalReplicaSnapshot(4, 2));
    expect(rowText(grid[0]!)).toBe("abc");
    parser.dispose();
  });
});

describe("an exception in an xterm listener, which no caller of xterm can catch", () => {
  type Internals = {
    _core: {
      _bufferService: {
        onScroll(listener: () => void): void;
        onResize(listener: () => void): void;
        buffers: { onBufferActivate(listener: () => void): void };
      };
    };
  };
  /** A backend and its terminal, whose own parts then get a broken listener. */
  function internals() {
    const getBuffer = vi.spyOn(Terminal.prototype, "buffer", "get");
    const parser = new XtermTerminalInterpreterBackend({ cols: 4, rows: 2, scrollback: 10 });
    const terminal = getBuffer.mock.contexts[0] as unknown as Internals;
    getBuffer.mockRestore();
    return { parser, service: terminal._core._bufferService };
  }
  const broken = () => {
    throw new RangeError(`listener ${POISON}`);
  };

  it.each([
    ["scroll", "1\r\n2\r\n3"],
    ["buffer change", "\x1b[?1049h"],
  ])("rejects that pane's write: %s", async (event, output) => {
    const { parser, service } = internals();
    const other = new XtermTerminalInterpreterBackend({ cols: 4, rows: 2, scrollback: 10 });
    if (event === "scroll") service.onScroll(broken);
    else service.buffers.onBufferActivate(broken);
    const [first, second] = await Promise.allSettled([
      parser.write(encode(output)),
      other.write(encode(output)),
    ]);
    expect(first).toMatchObject({ status: "rejected", reason: expect.any(RangeError) });
    expect(second.status).toBe("fulfilled");
    parser.dispose();
    other.dispose();
  });

  it("throws from that pane's resize", () => {
    const { parser, service } = internals();
    service.onResize(broken);
    expect(() => parser.resize(5, 3)).toThrow(RangeError);
    parser.dispose();
  });

  it("is only logged, without its text, when no pane's call is running", async () => {
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    const stderr = vi.spyOn(console, "error");
    try {
      const terminal = new Terminal({ cols: 4, rows: 2, allowProposedApi: true });
      terminal.onScroll(broken);
      const logged = getLogBuffer().length;
      await new Promise<void>((resolve) => terminal.write("1\r\n2\r\n3", resolve));
      const { _memoryCleanupQueue } = (
        terminal as unknown as {
          _core: { buffer: { _memoryCleanupQueue: { enqueue(task: () => void): void } } };
        }
      )._core.buffer;
      _memoryCleanupQueue.enqueue(() => {
        throw new SyntaxError(POISON);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const entries = getLogBuffer().slice(logged);
      expect(entries).toContainEqual(
        expect.objectContaining({
          level: "warn",
          data: expect.objectContaining({ error: "RangeError" }),
        }),
      );
      expect(JSON.stringify(entries)).toContain("SyntaxError");
      expect(JSON.stringify(entries)).not.toContain(POISON);
      expect(uncaught).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      terminal.dispose();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });
});

describe("a parser that failed", () => {
  it("rejects a write that the parser left unfinished", async () => {
    vi.spyOn(Terminal.prototype, "write").mockImplementation(() => {});
    const parser = new XtermTerminalInterpreterBackend({ cols: 4, rows: 2, scrollback: 10 });
    await expect(parser.write(encode("a"))).rejects.toThrow("did not finish a write");
    parser.dispose();
  });

  it("is never used again: no parse, resize or import on its unknown state", async () => {
    poisonParser();
    const parser = new XtermTerminalInterpreterBackend({ cols: 4, rows: 2, scrollback: 10 });
    await expect(parser.write(encode(POISON))).rejects.toThrow(TypeError);
    const write = vi.mocked(Terminal.prototype.write);
    const resize = vi.spyOn(Terminal.prototype, "resize");
    write.mockClear();
    await expect(parser.write(encode("more"))).rejects.toThrow(TypeError);
    expect(() => parser.resize(5, 3)).toThrow(TypeError);
    expect(() => parser.setAuthoritativeModes({})).toThrow(TypeError);
    expect(write).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
    parser.dispose();
  });
});

describe("a tmux without the scroll-on-clear option (before 3.3)", () => {
  it.each(["\x1b[H\x1b[J", "\x1b[2J\x1b[H"])(
    "a program that prints %j every frame needs no reseed, and history is tmux 3.2a's",
    async (clear) => {
      const parser = new XtermTerminalInterpreterBackend({ cols: 4, rows: 4, scrollback: 100 });
      parser.setAuthoritativeModes({ alternateScreen: false });
      for (let frame = 0; frame < 5; frame++) {
        await parser.write(encode(`${clear}a\r\n${frame}`));
        expect(parser.requiresNativeReseed()).toBe(false);
      }
      const { history } = parser.project(blankTerminalReplicaSnapshot(5, 4));
      expect(history.map(rowText)).toEqual(["a", "0", "a", "1", "a", "2", "a", "3"]);
      parser.dispose();
    },
  );
});

describe("the limit on reseeds", () => {
  it("allows one reseed at once, then holds the pane 2 s to 30 s", () => {
    let now = 0;
    const faults = new PaneOutputFaults(() => now);
    faults.note("pane-a");
    expect(faults.hold("pane-a")).toBeNull();
    const holds: number[] = [];
    for (let fault = 0; fault < 6; fault++) {
      faults.note("pane-a");
      const hold = faults.hold("pane-a")!;
      expect(hold.why).toBe("failed");
      holds.push(hold.retryInMs);
      now += hold.retryInMs;
      expect(faults.hold("pane-a")).toBeNull();
    }
    expect(holds).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(faults.hold("pane-b")).toBeNull();
    now += 60_000;
    faults.note("pane-a");
    expect(faults.hold("pane-a")).toBeNull();
  });

  it("names the error and its code, never its message", () => {
    const error = new TypeError(`bad\n    at secret (${POISON}:1:2)`);
    const origin = paneOutputFaultOrigin(error);
    expect(origin.error).toBe("TypeError");
    expect(JSON.stringify(origin)).not.toMatch(/secret|POISON/u);
    expect(paneOutputFaultOrigin(POISON)).toEqual({ error: "string", at: null });
  });
});

describe("a pane whose output throws, in a running session", () => {
  function session() {
    const sims: OwnedSnapshotChannel[] = [];
    let now = 0;
    const registry = new SessionRuntimeRegistry({
      generation,
      scheduler: { ...SYSTEM_SESSION_RUNTIME_SCHEDULER, nowMs: () => now },
      mirror: {
        createIo: (_session, handlers) => {
          const sim = new OwnedSnapshotChannel(
            handlers,
            (command) => {
              const reply = fixtureAutoReply(fixtureState())(command);
              if (reply) return reply;
              if (command.includes("capture-pane") && command.includes("-R -S"))
                return ["command capture-pane: unknown flag -V"];
              if (command.includes("capture-pane")) return ["seed"];
              if (command.startsWith("display-message")) return ["0 0 100 50"];
              return [];
            },
            () => ["seed"],
            (pane) => (pane === "%2" ? "0 0 99 50" : "0 0 100 50"),
          );
          const reply = sim.reply.bind(sim);
          sim.reply = (lines, ok = true) =>
            reply(lines, lines[0] === "command capture-pane: unknown flag -V" ? false : ok);
          sims.push(sim);
          return sim;
        },
        generatePaneId: () => "pane.mirror.generated",
        controlModeOwnershipRegistry: new ControlModeOwnershipRegistry(),
      },
    });
    return { registry, sims, advance: (ms: number) => (now += ms) };
  }
  const text = (updates: readonly CanonicalTerminalReplicaUpdate[]) => {
    type State = Parameters<typeof applyTerminalReplicaUpdate>[0];
    let state: State = null;
    for (const update of updates)
      state =
        applyTerminalReplicaUpdate(update.type === "terminal.seed" ? null : state, update).state ??
        state;
    return (state?.snapshot?.grid ?? []).map(rowText).join("\n");
  };

  it("faults the pane when its open synchronized update cannot be published", async () => {
    const { registry, sims } = session();
    try {
      const updates: CanonicalTerminalReplicaUpdate[] = [];
      await registry
        .connect(FIXTURE.session, "web", "client")
        .subscribeReplica("pane.alpha", (update) => updates.push(update));
      await vi.waitFor(() => expect(text(updates)).toContain("seed"));
      const logged = getLogBuffer().length;
      sims[0]!.output("%1", "\\033[?2026hOPEN");
      await new Promise((resolve) => setTimeout(resolve, 20));
      vi.spyOn(XtermTerminalInterpreterBackend.prototype, "project").mockImplementation(() => {
        throw new RangeError("projection");
      });
      await vi.waitFor(() => expect(updates.at(-1)!.type).toBe("terminal.tombstone"));
      expect(getLogBuffer().slice(logged)).toContainEqual(
        expect.objectContaining({
          level: "warn",
          data: expect.objectContaining({ pane: "pane.alpha", error: "RangeError" }),
        }),
      );
    } finally {
      await registry.dispose();
    }
  });

  it("forgets the faults of a pane that closed", async () => {
    poisonParser();
    const subscribe = vi.spyOn(MirrorService.prototype, "subscribe");
    const { registry, sims } = session();
    try {
      const client = registry.connect(FIXTURE.session, "web", "client");
      const open = async () => {
        const updates: CanonicalTerminalReplicaUpdate[] = [];
        await client.subscribeReplica("pane.alpha", (update) => updates.push(update));
        await vi.waitFor(() => expect(text(updates)).toContain("seed"));
        return updates;
      };
      const ended = (updates: CanonicalTerminalReplicaUpdate[]) =>
        vi.waitFor(() => expect(updates.at(-1)!.type).toBe("terminal.tombstone"));
      const fault = async () => {
        const updates = await open();
        sims[0]!.output("%1", POISON);
        await ended(updates);
      };
      await fault();
      const closing = await open();
      // As the channel reports a pane that left tmux.
      subscribe.mock.calls.at(-1)![0].onEvent({ type: "closed" });
      await ended(closing);
      expect(closing.at(-1)).toMatchObject({ tombstone: { reason: "pane-closed" } });
      // A second fault in a row would be held.
      await fault();
      await open();
    } finally {
      await registry.dispose();
    }
  });

  it("faults and reseeds that pane only, logs no terminal text, and is held if it repeats", async () => {
    poisonParser();
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    const { registry, sims, advance } = session();
    try {
      const client = registry.connect(FIXTURE.session, "web", "client");
      const open = async (pane: string) => {
        const updates: CanonicalTerminalReplicaUpdate[] = [];
        await client.subscribeReplica(pane, (update) => updates.push(update));
        await vi.waitFor(() => expect(text(updates)).toContain("seed"));
        return updates;
      };
      const closed = (updates: CanonicalTerminalReplicaUpdate[]) =>
        updates.some((update) => update.type === "terminal.tombstone");
      const sibling = await open("pane.beta");
      const first = await open("pane.alpha");
      const logged = getLogBuffer().length;

      sims[0]!.output("%1", POISON);
      await vi.waitFor(() => expect(closed(first)).toBe(true));
      const entries = getLogBuffer().slice(logged);
      expect(entries).toContainEqual(
        expect.objectContaining({
          level: "warn",
          component: "terminal-replica",
          data: expect.objectContaining({ pane: "pane.alpha", error: "TypeError" }),
        }),
      );
      expect(JSON.stringify(entries)).not.toContain(POISON);

      // The first fault reseeds at once, and the pane works again.
      const second = await open("pane.alpha");
      sims[0]!.output("%1", "ALIVE");
      await vi.waitFor(() => expect(text(second)).toContain("ALIVE"));

      sims[0]!.output("%1", POISON);
      await vi.waitFor(() => expect(closed(second)).toBe(true));
      const asked = sims[0]!.written.length;
      await expect(client.subscribeReplica("pane.alpha", () => {})).rejects.toMatchObject({
        name: "MirrorPaneHeldError",
      });
      expect(sims[0]!.written).toHaveLength(asked);
      advance(2_000);
      await open("pane.alpha");

      sims[0]!.output("%2", "SIBLING");
      await vi.waitFor(() => expect(text(sibling)).toContain("SIBLING"));
      expect(closed(sibling)).toBe(false);
      expect(sims).toHaveLength(1);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
      await registry.dispose();
    }
  });

  it.each([
    { manyPane: true, reason: "state-too-large", label: "a 126 client may reopen the pane alone" },
    { manyPane: false, reason: null, label: "any other client gets today's tombstone" },
  ])("$label", async ({ manyPane, reason }) => {
    poisonParser();
    const { registry, sims } = session();
    try {
      const messages: TerminalDeliveryServerMessage[] = [];
      await registry.connect(FIXTURE.session, "web", "client").openTerminalDelivery(
        "stream",
        "request",
        "pane.alpha",
        {
          protocolVersions: manyPane ? [1, 126] : [1],
          encodings: ["semantic-v1"],
          richPlacements: false,
        },
        (message) => {
          messages.push(message);
        },
        undefined,
        { manyPane },
      );
      await vi.waitFor(() =>
        expect(messages.some((message) => message.type === "terminal.delivery")).toBe(true),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      sims[0]!.output("%1", POISON);
      const faults = () =>
        messages.flatMap((message) =>
          message.type === "terminal.delivery.fault" ? [message.reason] : [],
        );
      if (reason) await vi.waitFor(() => expect(faults()).toEqual([reason]));
      else {
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(faults().filter((fault) => fault !== "source-closed")).toEqual([]);
      }
      expect(JSON.stringify(messages)).not.toContain(POISON);
    } finally {
      await registry.dispose();
    }
  });
});
