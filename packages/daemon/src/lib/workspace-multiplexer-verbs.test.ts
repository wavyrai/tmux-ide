import { PANE_NO_INPUT_FORMAT } from "./pane-no-input.ts";
import { testInteractionContext } from "../../test-support/interaction-evidence.ts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  parseMultiplexerPaneRows,
  resolvePaneRow,
  resolveWindowId,
  windowIdsOf,
  WorkspaceMultiplexerAuthority,
  WorkspaceMultiplexerError,
  type WorkspaceMultiplexerErrorCode,
} from "./workspace-multiplexer-verbs.ts";
import { exactName } from "@tmux-ide/tmux-bridge/session-target";
import { PaneCommandRefused, type PaneCommand, type PaneTmux } from "./pane-tmux.ts";
import { WindowLinkResolutionError } from "../terminal/mirror/window-link-authority.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";
import { INTERNAL_SEND_OPERATION_OPTION } from "./tmux-external-interaction-observer.ts";

/** Sends and reads as plain argv; the checks that tmux itself makes have their own live tests. */
function paneTmuxFor(run: (args: readonly string[]) => string): PaneTmux {
  return {
    sessionTarget: async (session) => exactName(session),
    listPanes: async (session, format) =>
      run(["list-panes", "-s", "-t", `=${session}:`, "-F", format]),
    run: async ({ authorize, commands, ordered, buffer }) => {
      authorize?.();
      if (!ordered) return runEach(run, commands);
      const fill = buffer ? [["set-buffer", "-b", buffer.name, "--", buffer.text]] : [];
      return run(
        [...fill, ...commands].flatMap((command, index) =>
          index === 0 ? [...command] : [";", ...command],
        ),
      );
    },
    runOnSession: async ({ authorize, commands }) => {
      authorize?.();
      try {
        return runEach(run, commands);
      } catch (error) {
        if (/no such (?:session|target)/u.test(String(error)))
          throw new PaneCommandRefused("session-missing");
        throw error;
      }
    },
  };
}
/** Commands of one action, each on its own; its conditions have their live tests. */
const runEach = (run: (args: readonly string[]) => string, commands: PaneCommand["commands"]) =>
  commands
    .map((command) => run(command))
    .filter((output) => output !== "")
    .join("\n");

// ---------------------------------------------------------------------------
// A tmux model just complete enough to answer the queries these verbs make.
//
// The point is not to reimplement tmux — it is that the authority's argv is
// asserted against a model that refuses malformed targets, so a verb that
// builds the wrong command fails here rather than in a live session.
// ---------------------------------------------------------------------------

interface FakePane {
  id: string;
  windowId: string;
  title: string;
  options: Map<string, string>;
  active: boolean;
  /** Cells, as tmux reports them. Panes of a window share the window's total. */
  width: number;
  height: number;
}

/** The window grid every fake pane divides up, and tmux's per-pane floor. */
const WINDOW_COLS = 200;
const WINDOW_ROWS = 50;
const MINIMUM_PANE_CELLS = 3;

interface FakeWindow {
  id: string;
  name: string;
  zoomed: boolean;
  active: boolean;
  options: Map<string, string>;
}

class FakeTmux {
  sessionName: string;
  alive = true;
  windows: FakeWindow[] = [];
  panes: FakePane[] = [];
  readonly calls: string[][] = [];
  captureOutput = "";
  #nextPane = 0;
  #nextWindow = 0;
  /** Argv prefix → thrown error, for failure-path tests. */
  failOn: { match: (args: readonly string[]) => boolean; error: Error } | null = null;
  /** Model tmux accepting a swap command without moving either pane. */
  ignoreSwap = false;

  constructor(sessionName: string) {
    this.sessionName = sessionName;
  }

  addWindow(name: string, paneCount = 1): FakeWindow {
    const window: FakeWindow = {
      id: `@${this.#nextWindow++}`,
      name,
      zoomed: false,
      active: this.windows.length === 0,
      options: new Map(),
    };
    this.windows.push(window);
    for (let index = 0; index < paneCount; index += 1) this.addPane(window.id);
    return window;
  }

  addPane(windowId: string, stamp?: string): FakePane {
    const pane: FakePane = {
      id: `%${this.#nextPane++}`,
      windowId,
      title: "Shell",
      options: new Map(),
      active: !this.panes.some((p) => p.windowId === windowId),
      width: WINDOW_COLS,
      height: WINDOW_ROWS,
    };
    if (stamp) pane.options.set("@tmux_ide_pane_id", stamp);
    this.panes.push(pane);
    return pane;
  }

  #pane(target: string): FakePane {
    const pane = this.panes.find((p) => p.id === target);
    if (!pane) throw new Error(`no such pane: ${target}`);
    return pane;
  }

  #window(target: string): FakeWindow {
    const window = this.windows.find((w) => w.id === target);
    if (!window) throw new Error(`no such window: ${target}`);
    return window;
  }

  /** Resolve `#{...}` fields for a pane, mirroring tmux's option inheritance. */
  #format(field: string, pane: FakePane): string {
    const window = this.#window(pane.windowId);
    const paneCount = this.panes.filter((p) => p.windowId === pane.windowId).length;
    switch (field) {
      case "#{pane_id}":
        return pane.id;
      case "#{pane_index}":
        return String(
          this.panes.filter((candidate) => candidate.windowId === pane.windowId).indexOf(pane),
        );
      case "#{pane_birth_id}":
      case PANE_NO_INPUT_FORMAT:
        return "";
      case "#{pane_width}":
        return String(pane.width);
      case "#{pane_height}":
        return String(pane.height);
      case "#{window_id}":
        return pane.windowId;
      case "#{window_name}":
        return window.name;
      case "#{window_panes}":
        return String(paneCount);
      case "#{?window_zoomed_flag,1,0}":
        return window.zoomed ? "1" : "0";
      case "#{?pane_active,1,0}":
        return pane.active ? "1" : "0";
      case "#{?window_active,1,0}":
        return window.active ? "1" : "0";
      case "#{session_id}":
        return "$0";
      case "#{session_name}":
        return this.sessionName;
      case "#{pane_title}":
        return pane.title;
      default: {
        if (field.startsWith("#{W:#{P:")) {
          const semanticPaneId = /@tmux_ide_pane_id\},([A-Za-z0-9._-]+)/u.exec(field)?.[1];
          if (!semanticPaneId) throw new Error(`unsupported pane loop: ${field}`);
          return this.panes
            .filter((candidate) => candidate.options.get("@tmux_ide_pane_id") === semanticPaneId)
            .map((candidate) => candidate.id)
            .join("");
        }
        const option = /^#\{(@[a-z_]+)\}$/u.exec(field)?.[1];
        if (!option) throw new Error(`unsupported format: ${field}`);
        return pane.options.get(option) ?? window.options.get(option) ?? "";
      }
    }
  }

  run = (args: readonly string[]): string => {
    this.calls.push([...args]);
    if (this.failOn?.match(args)) throw this.failOn.error;
    const [command] = args;
    switch (command) {
      case "has-session": {
        if (!this.alive || args[2] !== `=${this.sessionName}:`) throw new Error("no such session");
        return "";
      }
      case "kill-session": {
        if (!this.alive || args[2] !== "$0") throw new Error("no such session");
        this.alive = false;
        this.windows = [];
        this.panes = [];
        return "";
      }
      case "rename-session": {
        if (args[2] !== "$0") throw new Error("no such session");
        this.sessionName = args[3]!.replaceAll("##", "#");
        return "";
      }
      case "rename-window": {
        this.#window(args[2]!).name = args[3]!.replaceAll("##", "#");
        return "";
      }
      case "list-panes": {
        if (args[1] !== "-s" || args[2] !== "-t" || args[3] !== `=${this.sessionName}:`) {
          throw new Error("unsupported list-panes");
        }
        const fields = args[5]!.split("\t");
        return this.panes
          .map((pane) => fields.map((field) => this.#format(field, pane)).join("\t"))
          .join("\n");
      }
      case "display-message": {
        const pane =
          this.panes.find((p) => p.id === args[3]) ??
          this.panes.find((p) => p.windowId === args[3]) ??
          // tmux resolves a bare `=name` as a PANE target, not a session; only
          // the trailing-colon form names a session. The fake enforces that so
          // a verb that drops the colon fails here as well as live.
          (args[3] === `=${this.sessionName}:` || args[3] === "$0:" ? this.panes[0] : undefined);
        if (!pane) throw new Error(`no such target: ${args[3]}`);
        const tagged = /^([\w-]+ )(#.*)$/su.exec(args[4]!);
        if (tagged)
          return (
            tagged[1]! + tagged[2]!.replace(/#\{[^}]+\}/gu, (field) => this.#format(field, pane))
          );
        const before = args[4]!
          .split("\t")
          .map((field) => this.#format(field, pane))
          .join("\t");
        if (args.length === 5) return before;
        if (
          args[5] !== ";" ||
          args[6] !== "if-shell" ||
          args[7] !== "-F" ||
          args[8] !== "-t" ||
          args[9] !== args[3] ||
          typeof args[10] !== "string" ||
          typeof args[11] !== "string" ||
          args[12] !== "" ||
          args[13] !== ";" ||
          args[14] !== "display-message" ||
          args[15] !== "-p" ||
          args[16] !== "-t" ||
          args[17] !== args[3] ||
          args[18] !== args[4] ||
          args.length !== 19
        ) {
          throw new Error(`unsupported atomic selection: ${args.join(" ")}`);
        }
        const exactPrecondition = before.split("\t").slice(0, 4).join("\t");
        const condition = `#{==:${args[4]!.split("\t").slice(0, 4).join("\t")},${exactPrecondition}}`;
        if (args[10] === condition) {
          const selection = /^select-window -t (@[0-9]+) ; select-pane -t (%[0-9]+)$/u.exec(
            args[11]!,
          );
          if (!selection) throw new Error(`unsupported guarded selection: ${args[11]}`);
          for (const window of this.windows) window.active = window.id === selection[1];
          const selected = this.#pane(selection[2]!);
          for (const other of this.panes) {
            if (other.windowId === selected.windowId) other.active = other.id === selected.id;
          }
        }
        const selected = this.#pane(args[17]!);
        const after = args[18]!
          .split("\t")
          .map((field) => this.#format(field, selected))
          .join("\t");
        return `${before}\n${after}`;
      }
      case "capture-pane":
        return this.captureOutput;
      // Marking in the same command needs the real tmux; here the split is finished after it.
      case "run-shell":
        return "";
      case "if-shell":
        return this.run(args.at(-1)!.split(" "));
      case "set-option": {
        if (args[1] === "-w") return "";
        if (args[1] !== "-p") throw new Error("unsupported set-option");
        const pane = this.#pane(args[3]!);
        pane.options.set(args[4]!, args[5]!);
        if (args.length > 6) {
          if (
            args[6] !== ";" ||
            args[7] !== "send-keys" ||
            args[8] !== "-t" ||
            args[9] !== pane.id ||
            args[10] !== "-l" ||
            args[11] !== "--" ||
            typeof args[12] !== "string" ||
            args.length !== 13
          ) {
            throw new Error(`unsupported atomic send: ${args.join(" ")}`);
          }
          // Model the synchronous pinned after-hook: it records the marker and
          // removes it before tmux advances this command queue.
          pane.options.delete(args[4]!);
        }
        return "";
      }
      case "set-buffer": {
        if (
          args[1] !== "-b" ||
          args[3] !== "--" ||
          args[5] !== ";" ||
          args[6] !== "paste-buffer" ||
          args[7] !== "-d" ||
          args[8] !== "-b" ||
          args[9] !== args[2] ||
          args[10] !== "-t" ||
          args[12] !== ";" ||
          args[13] !== "set-option" ||
          args[14] !== "-p" ||
          args[15] !== "-t" ||
          args[16] !== args[11] ||
          args[19] !== ";" ||
          args[20] !== "send-keys" ||
          args[21] !== "-t" ||
          args[22] !== args[11] ||
          args[23] !== "Enter" ||
          args.length !== 24
        ) {
          throw new Error(`unsupported submitted send: ${args.join(" ")}`);
        }
        const pane = this.#pane(args[11]!);
        pane.options.set(args[17]!, args[18]!);
        // Model the synchronous pinned after-hook after the sole Enter key.
        pane.options.delete(args[17]!);
        return "";
      }
      case "split-window": {
        const source = this.#pane(args[7]!);
        const pane = this.addPane(source.windowId);
        return args[5]!.replace("#{pane_id}", pane.id);
      }
      case "set-environment":
        return "";
      case "kill-window": {
        const window = this.#window(args[2]!);
        this.windows = this.windows.filter((w) => w.id !== window.id);
        this.panes = this.panes.filter((p) => p.windowId !== window.id);
        return "";
      }
      case "kill-pane": {
        const pane = this.#pane(args[2]!);
        this.panes = this.panes.filter((p) => p.id !== pane.id);
        if (!this.panes.some((p) => p.windowId === pane.windowId)) {
          this.windows = this.windows.filter((w) => w.id !== pane.windowId);
        }
        return "";
      }
      case "resize-pane": {
        // Two forms, and telling them apart is the point: `-Z -t %n` toggles
        // zoom, `-t %n -x N` moves a border.
        if (args[1] === "-Z") {
          const window = this.#window(this.#pane(args[3]!).windowId);
          window.zoomed = !window.zoomed;
          return "";
        }
        if (args[1] !== "-t" || (args[3] !== "-x" && args[3] !== "-y")) {
          throw new Error(`unsupported resize-pane: ${args.join(" ")}`);
        }
        const pane = this.#pane(args[2]!);
        const siblings = this.panes.filter(
          (other) => other.windowId === pane.windowId && other.id !== pane.id,
        );
        const axis = args[3] === "-x" ? "width" : "height";
        const total = axis === "width" ? WINDOW_COLS : WINDOW_ROWS;
        // tmux clamps: a layout has a fixed total and a floor per pane, so the
        // size it settles on is very often not the size that was asked for.
        const ceiling = Math.max(MINIMUM_PANE_CELLS, total - siblings.length * MINIMUM_PANE_CELLS);
        const settled = Math.min(Math.max(Number(args[4]), MINIMUM_PANE_CELLS), ceiling);
        const given = pane[axis] - settled;
        pane[axis] = settled;
        for (const sibling of siblings) sibling[axis] += Math.trunc(given / siblings.length);
        if (args.length > 5) {
          if (
            args.length !== 11 ||
            args[5] !== ";" ||
            args[6] !== "display-message" ||
            args[7] !== "-p" ||
            args[8] !== "-t" ||
            args[9] !== pane.id ||
            args[10] !== (axis === "width" ? "#{pane_width}" : "#{pane_height}")
          )
            throw new Error("invalid resize readback");
          return this.#format(args[10]!, pane);
        }
        return "";
      }
      case "swap-pane": {
        if (args[1] !== "-s" || args[3] !== "-t") {
          throw new Error(`unsupported swap-pane: ${args.join(" ")}`);
        }
        const source = this.#pane(args[2]!);
        const target = this.#pane(args[4]!);
        if (source.windowId !== target.windowId) throw new Error("panes are in different windows");
        if (this.ignoreSwap) return "";
        const sourceIndex = this.panes.indexOf(source);
        const targetIndex = this.panes.indexOf(target);
        this.panes[sourceIndex] = target;
        this.panes[targetIndex] = source;
        return "";
      }
      case "select-window": {
        for (const window of this.windows) window.active = window.id === args[2];
        return "";
      }
      case "select-pane": {
        const pane = this.#pane(args[2]!);
        if (args[3] === "-T") pane.title = args[4]!.replaceAll("##", "#");
        for (const other of this.panes) {
          if (other.windowId === pane.windowId) other.active = other.id === pane.id;
        }
        return "";
      }
      case "send-keys": {
        if (args[1] !== "-t") throw new Error(`unsupported send-keys: ${args.join(" ")}`);
        this.#pane(args[2]!);
        if (args[3] === "-l" && args[4] === "--" && typeof args[5] === "string") return "";
        if (args[3] === "Enter" && args.length === 4) return "";
        throw new Error(`unsupported send-keys: ${args.join(" ")}`);
      }
      default:
        throw new Error(`unsupported tmux command: ${command}`);
    }
  };
}

const DAEMON_ID = "11111111-1111-4111-8111-111111111111";

async function expectRefusal(
  run: () => unknown,
  code: WorkspaceMultiplexerErrorCode,
): Promise<WorkspaceMultiplexerError> {
  let error: unknown = null;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WorkspaceMultiplexerError);
  expect((error as WorkspaceMultiplexerError).code).toBe(code);
  return error as WorkspaceMultiplexerError;
}

describe("pane listing parsing", () => {
  it("reads resize dimensions in the same observation and refuses malformed geometry", () => {
    const row = "%1\t0\t@2\tpane.abc\twin.def\t2\t0\t1\t";
    expect(parseMultiplexerPaneRows(`${row}\t40\t20`)[0]).toMatchObject({ width: 40, height: 20 });
    for (const dimensions of ["0\t20", "40\t-1", "NaN\t20", "40\t1.5", "40\t"])
      expect(() => parseMultiplexerPaneRows(`${row}\t${dimensions}`)).toThrow(
        WorkspaceMultiplexerError,
      );
  });
  it("reads one well-formed row", () => {
    const rows = parseMultiplexerPaneRows("%1\t2\t@2\tpane.abc\twin.def\t3\t1\t0\top-1");
    expect(rows).toEqual([
      {
        paneId: "%1",
        paneIndex: 2,
        windowId: "@2",
        semanticPaneId: "pane.abc",
        semanticWindowId: "win.def",
        windowPaneCount: 3,
        windowZoomed: true,
        paneActive: false,
        creationId: "op-1",
      },
    ]);
  });

  it("reads an empty listing as no panes rather than as one blank pane", () => {
    expect(parseMultiplexerPaneRows("")).toEqual([]);
  });

  it("reads absent stamps as null, not as empty strings", () => {
    const [row] = parseMultiplexerPaneRows("%1\t0\t@2\t\t\t1\t0\t1\t");
    expect(row).toMatchObject({
      semanticPaneId: null,
      semanticWindowId: null,
      creationId: null,
      paneActive: true,
    });
  });

  it("refuses a listing whose shape no longer matches", () => {
    expect(() => parseMultiplexerPaneRows("%1\t@2\tpane.abc")).toThrow(WorkspaceMultiplexerError);
    expect(() => parseMultiplexerPaneRows("nope\t0\t@2\ta\tb\t1\t0\t0\t")).toThrow(
      WorkspaceMultiplexerError,
    );
  });
});

describe("semantic target resolution", () => {
  const rows = parseMultiplexerPaneRows(
    ["%1\t0\t@1\tpane.a\twin.1\t2\t0\t1\t", "%2\t1\t@1\tpane.b\twin.1\t2\t0\t0\t"].join("\n"),
  );

  it("resolves a pane by its stamp", () => {
    expect(resolvePaneRow(rows, "pane.b").paneId).toBe("%2");
  });

  it("refuses an unknown stamp", () => {
    expect(() => resolvePaneRow(rows, "pane.z")).toThrow(/semantic identity/u);
  });

  it("refuses a duplicated stamp rather than guessing which pane was meant", () => {
    const duplicated = parseMultiplexerPaneRows(
      ["%1\t0\t@1\tpane.a\twin.1\t1\t0\t1\t", "%2\t0\t@2\tpane.a\twin.2\t1\t0\t0\t"].join("\n"),
    );
    const error = (() => {
      try {
        resolvePaneRow(duplicated, "pane.a");
        return null;
      } catch (caught) {
        return caught as WorkspaceMultiplexerError;
      }
    })();
    expect(error?.code).toBe("ambiguous_target");
  });

  it("names a window either by its own stamp or by a pane inside it", () => {
    expect(resolveWindowId(rows, { by: "window", semanticWindowId: "win.1" })).toBe("@1");
    expect(resolveWindowId(rows, { by: "pane", semanticPaneId: "pane.b" })).toBe("@1");
  });

  it("counts distinct windows once each", () => {
    expect(windowIdsOf(rows)).toEqual(["@1"]);
  });
});

describe("linked backing pane observations", () => {
  const line = "%0\t0\t@0\tpane.one\twindow.one\t1\t0\t1\t";
  it("collapses identical native panes repeated by session links", () => {
    const rows = parseMultiplexerPaneRows(`${line}\n${line}`);
    expect(rows).toHaveLength(1);
    expect(resolvePaneRow(rows, "pane.one").paneId).toBe("%0");
  });
  it("refuses conflicting repeated native observations", () => {
    expect(() =>
      parseMultiplexerPaneRows(`${line}\n${line.replace("pane.one", "pane.other")}`),
    ).toThrow(WorkspaceMultiplexerError);
  });
});

describe("the multiplexer authority", () => {
  let dir: string;
  let registry: WorkspaceRegistry;
  let tmux: FakeTmux;
  let authority: WorkspaceMultiplexerAuthority;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mux-verbs-"));
    registry = new WorkspaceRegistry({ dir, listSessions: () => ["work"] });
    registry.add({ name: "work", sessionName: "work", projectDir: dir });
    tmux = new FakeTmux("work");
    const editor = tmux.addWindow("editor");
    tmux.panes[0]!.options.set("@tmux_ide_pane_id", "pane.one");
    tmux.windows[0]!.options.set("@tmux_ide_window_id", "win.editor");
    const shell = tmux.addWindow("shell");
    tmux.panes[1]!.options.set("@tmux_ide_pane_id", "pane.two");
    tmux.windows[1]!.options.set("@tmux_ide_window_id", "win.shell");
    void editor;
    void shell;
    authority = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: DAEMON_ID,
      registry,
      io: {
        runTmux: tmux.run,
        paneTmux: paneTmuxFor(tmux.run),
        canonicalProjectDir: (path) => path,
      },
    });
    authority.adoptPaneInventory([
      { sessionName: "work", semanticPaneId: "pane.one", runtimePaneId: "%0", windowId: "@0" },
      { sessionName: "work", semanticPaneId: "pane.two", runtimePaneId: "%1", windowId: "@1" },
    ]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const request = (intent: Record<string, unknown>, operationId = randomUUID()) => ({
    operationId,
    expectedDaemonInstanceId: DAEMON_ID,
    intent: { workspaceName: "work", ...intent } as never,
  });

  describe("authoritative link routing", () => {
    const target = {
      liveSessionId: `live-session.${"a".repeat(20)}`,
      linkId: `window-link.${"b".repeat(32)}`,
      expectedSemanticWindowId: "window.editor",
      linkRevision: 2,
    };
    it.each(["select", "unlink"] as const)("routes %s without native rediscovery", async (verb) => {
      const execute = vi.fn(async () => ({ outcome: "applied" as const, windowLinks: null }));
      const result = await authority.mutateWindowLink(
        request({ verb: `workspace.window.link.${verb}`, target }),
        execute,
      );
      expect(execute).toHaveBeenCalledExactlyOnceWith("work", { action: verb, target });
      expect(result).toMatchObject({
        verb: `workspace.window.link.${verb}`,
        target,
        outcome: "applied",
      });
      expect(tmux.calls).toEqual([]);
    });
    it("times canonical link work without letting a failed diagnostic own selection", async () => {
      const execute = vi.fn(async () => ({ outcome: "applied" as const, windowLinks: null }));
      const record = vi.fn();
      let micros = 0;
      await authority.mutateWindowLink(
        request({ verb: "workspace.window.link.select", target }),
        execute,
        { nowMicros: () => ++micros, record },
      );
      expect(record.mock.calls).toEqual([
        ["semantic-workspace-lookup", 1, 2],
        ["window-link-effect-proof", 3, 4],
      ]);
      await expect(
        authority.mutateWindowLink(
          request({ verb: "workspace.window.link.select", target }),
          execute,
          {
            nowMicros: () => {
              throw new Error("unavailable clock");
            },
            record,
          },
        ),
      ).resolves.toMatchObject({ outcome: "applied" });
      expect(execute).toHaveBeenCalledTimes(2);
    });
    it("forwards explicit pane context and leaves legacy ambiguity to the link authority", async () => {
      const execute = vi.fn(async () => ({ outcome: "applied" as const, windowLinks: null }));
      await authority.mutateWindowLink(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.one", windowLink: target }),
        execute,
      );
      expect(execute).toHaveBeenCalledExactlyOnceWith("work", {
        action: "select",
        target,
        paneId: "pane.one",
      });
      execute.mockImplementationOnce(async () => {
        throw new WindowLinkResolutionError("window_link_ambiguous");
      });
      await expect(
        authority.mutateWindowLink(
          request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" }),
          execute,
        ),
      ).rejects.toMatchObject({ code: "window_link_ambiguous" });
      expect(tmux.calls).toEqual([]);
    });
    it.each([
      ["stale", "window_link_stale"],
      ["native-refused", "mutation_failed"],
      ["indeterminate", "mutation_unverified"],
    ] as const)("does not retry %s", async (outcome, code) => {
      const execute = vi.fn(async () => ({ outcome, windowLinks: null }));
      await expect(
        authority.mutateWindowLink(
          request({ verb: "workspace.window.link.unlink", target }),
          execute,
        ),
      ).rejects.toMatchObject({ code });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(tmux.calls).toEqual([]);
    });
    it("rejects a different daemon generation before consulting link authority", async () => {
      const execute = vi.fn(async () => ({ outcome: "applied" as const, windowLinks: null }));
      await expect(
        authority.mutateWindowLink(
          {
            ...request({ verb: "workspace.window.link.unlink", target }),
            expectedDaemonInstanceId: randomUUID(),
          },
          execute,
        ),
      ).rejects.toMatchObject({ code: "daemon_instance_mismatch" });
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("refuses a request from a different daemon generation", async () => {
    await expectRefusal(
      () =>
        authority.mutate({
          operationId: randomUUID(),
          expectedDaemonInstanceId: randomUUID(),
          intent: { verb: "workspace.session.kill", workspaceName: "work" },
        }),
      "daemon_instance_mismatch",
    );
  });

  it("refuses an unregistered workspace", async () => {
    await expectRefusal(
      () => authority.mutate(request({ verb: "workspace.session.kill", workspaceName: "ghost" })),
      "workspace_not_found",
    );
  });

  describe("split", () => {
    it("splits right and stamps the new pane like a created one", async () => {
      const result = await authority.mutate(
        request({
          verb: "workspace.window.split",
          semanticPaneId: "pane.one",
          direction: "right",
        }),
      );
      expect(result).toMatchObject({ verb: "workspace.window.split", outcome: "applied" });
      const split = tmux.calls.find((args) => args[0] === "split-window")!;
      expect(split).toEqual([
        "split-window",
        "-h",
        "-d",
        "-P",
        "-F",
        expect.stringMatching(/^split-[0-9a-f-]+ #\{pane_id\}$/u),
        "-t",
        "%0",
        "-c",
        dir,
      ]);
      expect(tmux.calls).toContainEqual(["set-environment", "-r", "-t", "=work:", "NO_COLOR"]);
      expect(tmux.calls).toContainEqual([
        "set-environment",
        "-t",
        "=work:",
        "COLORTERM",
        "truecolor",
      ]);
      const created = tmux.panes.find((pane) => pane.id === "%2")!;
      expect(created.windowId).toBe("@0");
      expect(created.options.get("@tmux_ide_pane_id")).toBe(
        (result as { semanticPaneId: string }).semanticPaneId,
      );
      expect(created.options.get("@ide_type")).toBe("shell");
      expect(created.options.get("@ide_name")).toBe(
        (result as { displayTitle: string }).displayTitle,
      );
      expect(created.options.get("@ide_name")).toMatch(/^[a-z]+-[a-z]+$/u);
      expect(created.options.get("@tmux_ide_name_source")).toBe("generated");
    });

    it("splits down with the vertical flag", async () => {
      await authority.mutate(
        request({
          verb: "workspace.window.split",
          semanticPaneId: "pane.one",
          direction: "down",
          displayTitle: "Logs",
        }),
      );
      expect(tmux.calls.find((args) => args[0] === "split-window")![1]).toBe("-v");
      expect(tmux.panes.find((pane) => pane.id === "%2")!.options.get("@ide_name")).toBe("Logs");
      expect(
        tmux.panes.find((pane) => pane.id === "%2")!.options.get("@tmux_ide_name_source"),
      ).toBe("manual");
    });

    it("kills the pane it made when stamping cannot be verified", async () => {
      tmux.failOn = {
        match: (args) => args[0] === "set-option" && args[4] === "@ide_type",
        error: new Error("option refused"),
      };
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.window.split",
              semanticPaneId: "pane.one",
              direction: "right",
            }),
          ),
        "mutation_failed",
      );
      // The half-built pane must not survive the failure.
      expect(tmux.panes.some((pane) => pane.id === "%2")).toBe(false);
    });

    it("does not split twice for a repeated operation id", async () => {
      const operationId = randomUUID();
      const intent = {
        verb: "workspace.window.split",
        semanticPaneId: "pane.one",
        direction: "right",
      };
      const first = await authority.mutate(request(intent, operationId));
      const paneCount = tmux.panes.length;
      const second = await authority.mutate(request(intent, operationId));
      expect(second).toMatchObject({ outcome: "replayed" });
      expect((second as { semanticPaneId: string }).semanticPaneId).toBe(
        (first as { semanticPaneId: string }).semanticPaneId,
      );
      expect(tmux.panes.length).toBe(paneCount);
    });
  });

  describe("send", () => {
    it("delivers submitted text as one atomic marked effect, then returns only safe metadata", async () => {
      const text = "hello; $(never-run) \ud83d\udc4b";
      const operationId = randomUUID();
      const result = await authority.sendToPane(
        request(
          {
            verb: "workspace.pane.send",
            sourceSemanticPaneId: "pane.two",
            semanticPaneId: "pane.one",
            text,
            submit: true,
            origin: "sdk",
          },
          operationId,
        ),
      );

      expect(tmux.calls).toContainEqual([
        "set-buffer",
        "-b",
        `tmux-ide-send-${operationId}`,
        "--",
        text,
        ";",
        "paste-buffer",
        "-d",
        "-b",
        `tmux-ide-send-${operationId}`,
        "-t",
        "%0",
        ";",
        "set-option",
        "-p",
        "-t",
        "%0",
        INTERNAL_SEND_OPERATION_OPTION,
        `${DAEMON_ID}:${operationId}`,
        ";",
        "send-keys",
        "-t",
        "%0",
        "Enter",
      ]);
      expect(result).toMatchObject({
        verb: "workspace.pane.send",
        outcome: "applied",
        sourceSemanticPaneId: "pane.two",
        semanticPaneId: "pane.one",
        origin: "sdk",
        submitted: true,
        characterCount: Array.from(text).length,
        byteCount: Buffer.byteLength(text, "utf8"),
      });
      expect(JSON.stringify(result)).not.toContain(text);
    });

    it("refuses an unverified source identity before sending any input", async () => {
      const sendsBefore = tmux.calls.filter((args) => args.includes("send-keys")).length;
      await expect(
        authority.sendToPane(
          request({
            verb: "workspace.pane.send",
            sourceSemanticPaneId: "pane.not-in-workspace",
            semanticPaneId: "pane.one",
            text: "never delivered",
            submit: true,
            origin: "sdk",
          }),
        ),
      ).rejects.toMatchObject({ code: "pane_not_found" });
      expect(tmux.calls.filter((args) => args.includes("send-keys"))).toHaveLength(sendsBefore);
    });
  });

  describe("a send or read that fails", () => {
    const intent = {
      workspaceName: "work",
      semanticPaneId: "pane.one",
      origin: "sdk" as const,
    };
    const send = (submit = true) =>
      request({ ...intent, verb: "workspace.pane.send", text: "x", submit });
    const read = { ...intent, verb: "workspace.pane.read" as const };

    /** The first command fails; what comes after it is the clean-up. */
    function failing(error: Error) {
      const commands: PaneCommand[] = [];
      let hold!: () => void;
      const held = new Promise<string>((resolve) => (hold = () => resolve("")));
      const subject = new WorkspaceMultiplexerAuthority({
        daemonInstanceId: DAEMON_ID,
        registry,
        io: {
          runTmux: tmux.run,
          paneTmux: {
            listPanes: paneTmuxFor(tmux.run).listPanes,
            run: async (command) => {
              commands.push(command);
              if (commands.length === 1) throw error;
              return held;
            },
          },
        },
      });
      return { subject, commands, hold };
    }

    it("calls a send without an answer unknown", async () => {
      const { subject } = failing(new Error("deadline exceeded"));
      await expect(subject.sendToPane(send())).rejects.toMatchObject({ code: "outcome_unknown" });
    });

    it("calls a send that tmux refused failed", async () => {
      const { subject } = failing(new PaneCommandRefused("not-delivered"));
      await expect(subject.sendToPane(send())).rejects.toMatchObject({
        code: "mutation_failed",
        context: { reason: "not-delivered" },
      });
    });

    it("calls a send unknown when the pane can't be checked afterwards", async () => {
      let lists = 0;
      const subject = new WorkspaceMultiplexerAuthority({
        daemonInstanceId: DAEMON_ID,
        registry,
        io: {
          runTmux: tmux.run,
          paneTmux: paneTmuxFor((args) => {
            if (args[0] === "list-panes" && ++lists > 1) throw new Error("deadline exceeded");
            return tmux.run(args);
          }),
        },
      });
      await expect(subject.sendToPane(send())).rejects.toMatchObject({ code: "outcome_unknown" });
    });

    it("cleans up only its own mark and buffer, and answers before that is done", async () => {
      const { subject, commands, hold } = failing(new Error("deadline exceeded"));
      const sent = send();
      await expect(subject.sendToPane(sent)).rejects.toThrow();
      expect(commands[1]).toMatchObject({
        paneId: "%0",
        ordered: false,
        commands: [
          [
            ...["if-shell", "-F", "-t", "%0"],
            `#{==:#{${INTERNAL_SEND_OPERATION_OPTION}},${DAEMON_ID}:${sent.operationId}}`,
            `set-option -pu -t %0 ${INTERNAL_SEND_OPERATION_OPTION}`,
          ],
          ["delete-buffer", "-b", `tmux-ide-send-${sent.operationId}`],
        ],
      });
      expect(commands[1]!.signal!.aborted).toBe(false);
      await subject.dispose();
      expect(commands[1]!.signal!.aborted).toBe(true);
      hold();
    });

    it("passes on why a caller may not do it any more, with nothing to clean up", async () => {
      const cause = new Error("stale credential");
      const refused = new PaneCommandRefused("not-authorized", { cause });
      for (const act of [
        (subject: WorkspaceMultiplexerAuthority) => subject.sendToPane(send()),
        (subject: WorkspaceMultiplexerAuthority) => subject.readPane(randomUUID(), read),
      ]) {
        const { subject, commands } = failing(refused);
        await expect(act(subject)).rejects.toBe(cause);
        expect(commands).toHaveLength(1);
      }
    });

    it("keeps captured text from a caller that lost its right to it meanwhile", async () => {
      tmux.captureOutput = "private";
      let checks = 0;
      await expect(
        authority.readPane(randomUUID(), read, undefined, {
          authorize: () => {
            if (++checks > 1) throw new Error("stale credential");
          },
        }),
      ).rejects.toThrow("stale credential");
    });
  });

  describe("authored native execution", () => {
    const intent = {
      verb: "workspace.pane.send" as const,
      workspaceName: "work",
      semanticPaneId: "pane.one",
      origin: "sdk" as const,
      text: ";",
      submit: false,
    };
    const context = {
      executionId: "00000000-0000-4000-8000-000000000001",
      authoredReceiptAdmissionSequence: 1,
      interactionContext: testInteractionContext(intent),
      origin: "cli" as const,
    };
    function nativeAuthority(
      native: NonNullable<
        import("./workspace-multiplexer-verbs.ts").WorkspaceMultiplexerIo["runAuthoredNative"]
      >,
      changeBirth = false,
    ) {
      let lists = 0;
      return new WorkspaceMultiplexerAuthority({
        daemonInstanceId: DAEMON_ID,
        registry,
        io: {
          canonicalProjectDir: (path) => path,
          runTmux: tmux.run,
          paneTmux: paneTmuxFor((args) => {
            const output = tmux.run(args);
            if (args[0] !== "list-panes") return output;
            return output
              .split("\n")
              .map(
                (line) =>
                  `${line.slice(0, line.lastIndexOf("\t"))}\t${changeBirth && lists++ > 1 ? "8" : "7"}`,
              )
              .join("\n");
          }),
          runAuthoredNative: native,
        },
      });
    }
    it.each([false, true])(
      "preserves structured literal payload without native completion markers, submit=%s",
      async (submit) => {
        const native = vi.fn(
          async (
            _request: import("./workspace-multiplexer-verbs.ts").AuthoredNativeCommandRequest,
          ) => ({ output: "" }),
        );
        const subject = nativeAuthority(native);
        await subject.sendToPane(
          request({ ...intent, submit, sourceSemanticPaneId: "pane.two" }),
          context,
        );
        const plan = native.mock
          .calls[0]![0] as unknown as import("./workspace-multiplexer-verbs.ts").AuthoredNativeCommandRequest;
        expect(plan).toMatchObject({
          context,
          targetPaneId: "%0",
          targetBirthId: "7",
          expectedKinds: submit ? ["paste-buffer", "send-keys"] : ["send-keys"],
        });
        expect(
          submit ? plan.buffer!.text : plan.commands.find((cmd) => cmd[0] === "send-keys")!.at(-1),
        ).toBe(";");
        expect(
          plan.commands.some(
            (cmd) => cmd[0] === "set-option" && cmd.includes(INTERNAL_SEND_OPERATION_OPTION),
          ),
        ).toBe(false);
        expect(tmux.calls.some((cmd) => cmd[0] === "send-keys" || cmd[0] === "set-buffer")).toBe(
          false,
        );
      },
    );
    it("uses stock only when native declines before dispatch; never on a thrown native error", async () => {
      const native = vi.fn(async () => null);
      const subject = nativeAuthority(native);
      await subject.sendToPane(request({ ...intent, text: "safe" }), context);
      expect(native).toHaveBeenCalledTimes(1);
      expect(tmux.calls.some((cmd) => cmd.includes("send-keys"))).toBe(true);
      expect(tmux.calls.some((cmd) => cmd.includes(INTERNAL_SEND_OPERATION_OPTION))).toBe(true);
      tmux.calls.length = 0;
      const failure = nativeAuthority(async () => {
        throw new Error("partial effect");
      });
      await expect(failure.sendToPane(request(intent), context)).rejects.toMatchObject({
        code: "outcome_unknown",
      });
      expect(tmux.calls.some((cmd) => cmd.includes(INTERNAL_SEND_OPERATION_OPTION))).toBe(false);
      expect(tmux.calls.some((cmd) => cmd[0] === "send-keys" || cmd[0] === "paste-buffer")).toBe(
        false,
      );
    });
    it.each([false, true])(
      "sends text that looks like a read's mark (submit: %s)",
      async (submit) => {
        const text = "tmux-ide-read-by-me";
        const native = vi.fn(
          async (
            _request: import("./workspace-multiplexer-verbs.ts").AuthoredNativeCommandRequest,
          ) => ({ output: "" }),
        );
        await nativeAuthority(native).sendToPane(request({ ...intent, text, submit }), context);
        const sent = native.mock.calls
          .flatMap(([call]) => [...call.commands, [call.buffer?.text]])
          .flat();
        expect(sent.filter((word) => word === text)).toHaveLength(1);
      },
    );
    it("preserves capture bytes and rejects a birth change even when the address is unchanged", async () => {
      const read = {
        verb: "workspace.pane.read" as const,
        workspaceName: "work",
        semanticPaneId: "pane.one",
        origin: "sdk" as const,
      };
      const native = vi.fn(
        async (
          _request: import("./workspace-multiplexer-verbs.ts").AuthoredNativeCommandRequest,
        ) => ({ output: '{"type":"operation-identity"}\n\n' }),
      );
      await expect(
        nativeAuthority(native).readPane(randomUUID(), read, context),
      ).resolves.toMatchObject({
        text: '{"type":"operation-identity"}\n\n',
      });
      await expect(
        nativeAuthority(native, true).readPane(randomUUID(), read, context),
      ).rejects.toMatchObject({ code: "mutation_unverified" });
      await expect(
        nativeAuthority(native, true).sendToPane(request(intent), context),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
    });
    it("does not infer native authority from caller intent when trusted context is absent", async () => {
      const native = vi.fn(
        async (
          _request: import("./workspace-multiplexer-verbs.ts").AuthoredNativeCommandRequest,
        ) => ({ output: "" }),
      );
      await nativeAuthority(native).sendToPane(
        request({ ...intent, text: "safe", sourceSemanticPaneId: "pane.two" }),
      );
      expect(native).not.toHaveBeenCalled();
    });
  });

  describe("session runtime read", () => {
    const intent = {
      verb: "workspace.pane.read" as const,
      workspaceName: "work",
      semanticPaneId: "pane.one",
      origin: "sdk" as const,
    };
    it("returns the same single captured response including trailing blank lines", async () => {
      tmux.captureOutput = "\u001b[31mhello é\u001b[0m\n\n";
      const result = await authority.readPane(randomUUID(), intent);
      expect(result).toMatchObject({
        text: tmux.captureOutput,
        byteCount: Buffer.byteLength(tmux.captureOutput),
        capturedByteCount: Buffer.byteLength(tmux.captureOutput),
        truncated: false,
        format: "ansi",
      });
      expect(tmux.calls.filter((args) => args.includes("capture-pane"))).toHaveLength(1);
    });
    it("retains a UTF8-safe tail within the response byte limit", async () => {
      tmux.captureOutput = "🙂".repeat(5000) + "end";
      const result = await authority.readPane(randomUUID(), intent);
      expect(result.byteCount).toBeLessThanOrEqual(16384);
      expect(result.byteCount).toBe(Buffer.byteLength(result.text));
      expect(result.capturedByteCount).toBe(20003);
      expect(result.truncated).toBe(true);
      expect(result.text).not.toContain("�");
      expect(tmux.captureOutput.endsWith(result.text)).toBe(true);
    });
    it("fails rather than reporting a successful partial capture past the subprocess limit", async () => {
      tmux.captureOutput = "x".repeat(65537);
      await expect(authority.readPane(randomUUID(), intent)).rejects.toThrowError(
        expect.objectContaining({
          code: "mutation_failed",
          context: expect.objectContaining({ reason: "pane_capture_output_limit" }),
        }),
      );
    });
    it("does not expose private captured bytes from subprocess failures", async () => {
      tmux.failOn = {
        match: (args) => args.includes("capture-pane"),
        error: new Error("stdout maxBuffer: private terminal contents"),
      };
      let failure: unknown;
      try {
        await authority.readPane(randomUUID(), intent);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        code: "mutation_failed",
        context: expect.objectContaining({ reason: "pane_capture_failed" }),
      });
      expect(JSON.stringify(failure)).not.toContain("private terminal");
      expect((failure as Error).cause).toBeUndefined();
      expect(tmux.calls.filter((args) => args.includes("capture-pane"))).toHaveLength(1);
    });
    it("refuses a semantic identity that changes during capture", async () => {
      const observed = new WorkspaceMultiplexerAuthority({
        daemonInstanceId: DAEMON_ID,
        registry,
        io: {
          runTmux: tmux.run,
          paneTmux: paneTmuxFor((args) => {
            const output = tmux.run(args);
            if (args.includes("capture-pane")) tmux.panes[0]!.id = "%99";
            return output;
          }),
        },
      });
      await expect(observed.readPane(randomUUID(), intent)).rejects.toThrowError(
        expect.objectContaining({ code: "mutation_unverified" }),
      );
    });
    it("does not capture after authority disposal", async () => {
      await authority.dispose();
      await expect(authority.readPane(randomUUID(), intent)).rejects.toThrowError(
        expect.objectContaining({ code: "workspace_unavailable" }),
      );
      expect(tmux.calls.filter((args) => args.includes("capture-pane"))).toHaveLength(0);
    });

    it("captures one semantic pane with its mark in the same command", async () => {
      const operationId = randomUUID();
      await authority.readPane(operationId, {
        verb: "workspace.pane.read",
        workspaceName: "work",
        semanticPaneId: "pane.one",
        origin: "sdk",
      });

      expect(tmux.calls).toContainEqual([
        "capture-pane",
        "-p",
        "-e",
        "-J",
        "-S",
        "-2000",
        "-t",
        "%0",
        "-b",
        `tmux-ide-read-by-${DAEMON_ID}:${operationId}`,
      ]);
      expect(tmux.calls.flat()).not.toContain("@tmux_ide_read_operation");
    });
  });

  describe("kill", () => {
    it("kills a window and reports what is left", async () => {
      const result = await authority.mutate(
        request({
          verb: "workspace.window.kill",
          target: { by: "window", semanticWindowId: "win.shell" },
        }),
      );
      expect(result).toMatchObject({ outcome: "applied", remainingWindowCount: 1 });
      expect(tmux.windows.map((window) => window.name)).toEqual(["editor"]);
    });

    it("refuses to kill the session's last window", async () => {
      await authority.mutate(
        request({
          verb: "workspace.window.kill",
          target: { by: "window", semanticWindowId: "win.shell" },
        }),
      );
      const error = await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.window.kill",
              target: { by: "window", semanticWindowId: "win.editor" },
            }),
          ),
        "last_window_refused",
      );
      expect(error.message).toMatch(/Close the session instead/u);
      expect(tmux.windows).toHaveLength(1);
    });

    it("kills a pane and says when that closed its window too", async () => {
      const result = await authority.mutate(
        request({ verb: "workspace.pane.kill", semanticPaneId: "pane.two" }),
      );
      expect(result).toMatchObject({ windowClosed: true, remainingWindowCount: 1 });
    });

    it("kills one pane of a split without closing the window", async () => {
      tmux.addPane("@1").options.set("@tmux_ide_pane_id", "pane.three");
      const result = await authority.mutate(
        request({ verb: "workspace.pane.kill", semanticPaneId: "pane.three" }),
      );
      expect(result).toMatchObject({ windowClosed: false, remainingWindowCount: 2 });
      expect(tmux.windows).toHaveLength(2);
    });

    it("refuses the last pane of the last window instead of ending the session", async () => {
      await authority.mutate(
        request({
          verb: "workspace.window.kill",
          target: { by: "window", semanticWindowId: "win.shell" },
        }),
      );
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.kill", semanticPaneId: "pane.one" })),
        "last_pane_refused",
      );
      expect(tmux.sessionName).toBe("work");
      expect(tmux.panes).toHaveLength(1);
    });

    it("kills the session when that is what was actually asked for", async () => {
      const result = await authority.mutate(request({ verb: "workspace.session.kill" }));
      expect(result).toMatchObject({ verb: "workspace.session.kill", outcome: "applied" });
      expect(tmux.alive).toBe(false);
    });

    it("reports an already-dead session as unchanged rather than claiming the kill", async () => {
      tmux.alive = false;
      const result = await authority.mutate(request({ verb: "workspace.session.kill" }));
      expect(result).toMatchObject({ outcome: "unchanged" });
    });
  });

  describe("rename", () => {
    it("renames a pane by semantic identity and marks the name as manual", async () => {
      const name = "Build #{pane_id} monitor";
      const result = await authority.mutate(
        request({
          verb: "workspace.rename",
          scope: "pane",
          semanticPaneId: "pane.one",
          name,
        }),
      );
      expect(result).toMatchObject({
        outcome: "applied",
        scope: "pane",
        name,
      });
      expect(tmux.panes[0]!.options.get("@ide_name")).toBe(name);
      expect(tmux.panes[0]!.options.get("@tmux_ide_name_source")).toBe("manual");
      expect(tmux.panes[0]!.title).toBe(name);
      expect(tmux.calls).toContainEqual([
        "select-pane",
        "-t",
        "%0",
        "-T",
        "Build ##{pane_id} monitor",
      ]);
    });

    it("renames the session and moves the registry with it", async () => {
      const result = await authority.mutate(
        request({ verb: "workspace.rename", scope: "session", name: "rebuilt" }),
      );
      expect(result).toMatchObject({ outcome: "applied", scope: "session", name: "rebuilt" });
      expect(tmux.sessionName).toBe("rebuilt");
      // The workspace name is identity and never moves; only the session does.
      expect(registry.get("work")?.sessionName).toBe("rebuilt");
      tmux.calls.length = 0;
      expect(
        await authority.mutate(
          request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
        ),
      ).toMatchObject({ outcome: "applied" });
      expect(tmux.calls).toHaveLength(1);
    });

    it.each(["opened", "only discovered"])(
      "leaves one workspace when the sessions are listed during the rename (%s)",
      async (kind) => {
        if (kind === "only discovered") {
          registry.remove("work");
          registry.add({ name: "work", projectDir: dir, persistence: "volatile" });
        }
        const removed: string[] = [];
        registry.on("workspace.removed", (name) => removed.push(name));
        // tmux has the new name and the registry not yet: what a listing does then.
        const push = tmux.calls.push.bind(tmux.calls);
        let listed = false;
        tmux.calls.push = (...calls) => {
          if (!listed && tmux.sessionName === "rebuilt") {
            listed = true;
            if (registry.isVolatile("work")) registry.remove("work");
            registry.add({ name: "rebuilt", projectDir: dir, persistence: "volatile" });
          }
          return push(...calls);
        };
        const result = await authority.mutate(
          request({ verb: "workspace.rename", scope: "session", name: "rebuilt" }),
        );
        expect(listed).toBe(true);
        expect(result).toMatchObject({ outcome: "applied", name: "rebuilt" });
        const left = registry.list().filter(({ sessionName }) => sessionName === "rebuilt");
        expect(left.map(({ name }) => name)).toEqual([kind === "opened" ? "work" : "rebuilt"]);
        expect(removed).toEqual([kind === "opened" ? "rebuilt" : "work"]);
      },
    );

    it("renames a window and follows the display title of its only pane", async () => {
      await authority.mutate(
        request({
          verb: "workspace.rename",
          scope: "window",
          target: { by: "pane", semanticPaneId: "pane.one" },
          name: "Notes",
        }),
      );
      expect(tmux.windows[0]!.name).toBe("Notes");
      expect(tmux.panes[0]!.options.get("@ide_name")).toBe("Notes");
    });

    it("leaves per-pane titles alone when the window is split", async () => {
      const extra = tmux.addPane("@0");
      extra.options.set("@tmux_ide_pane_id", "pane.extra");
      extra.options.set("@ide_name", "Server");
      await authority.mutate(
        request({
          verb: "workspace.rename",
          scope: "window",
          target: { by: "window", semanticWindowId: "win.editor" },
          name: "Work",
        }),
      );
      expect(tmux.windows[0]!.name).toBe("Work");
      expect(extra.options.get("@ide_name")).toBe("Server");
    });

    it("escapes a name tmux would otherwise format-expand", async () => {
      await authority.mutate(
        request({
          verb: "workspace.rename",
          scope: "window",
          target: { by: "pane", semanticPaneId: "pane.one" },
          name: "#{pane_id}",
        }),
      );
      const rename = tmux.calls.find((args) => args[0] === "rename-window")!;
      expect(rename[3]).toBe("##{pane_id}");
      expect(tmux.windows[0]!.name).toBe("#{pane_id}");
    });

    it("reports an unchanged session rename without touching tmux", async () => {
      const result = await authority.mutate(
        request({ verb: "workspace.rename", scope: "session", name: "work" }),
      );
      expect(result).toMatchObject({ outcome: "unchanged" });
      expect(tmux.calls.some((args) => args[0] === "rename-session")).toBe(false);
    });
  });

  describe("resize", () => {
    /** Two panes in one window: the shape a border drag actually happens in. */
    const split = (): void => {
      const second = tmux.addPane("@0");
      second.options.set("@tmux_ide_pane_id", "pane.split");
      second.width = 100;
      tmux.panes.find((pane) => pane.id === "%0")!.width = 100;
    };

    it("moves one border and reports the size tmux settled on", async () => {
      split();
      const result = await authority.mutate(
        request({
          verb: "workspace.pane.resize",
          semanticPaneId: "pane.one",
          axis: "cols",
          cells: 140,
        }),
      );
      expect(result).toMatchObject({
        verb: "workspace.pane.resize",
        outcome: "applied",
        axis: "cols",
        cells: 140,
      });
      expect(tmux.panes.find((pane) => pane.id === "%0")!.width).toBe(140);
      // The argv is the one-axis form, never the zoom form.
      const resize = tmux.calls.find((args) => args[0] === "resize-pane")!;
      expect(resize).toEqual([
        "resize-pane",
        "-t",
        "%0",
        "-x",
        "140",
        ";",
        "display-message",
        "-p",
        "-t",
        "%0",
        "#{pane_width}",
      ]);
      expect(tmux.calls).toHaveLength(2);
    });

    it("refuses a retained resize when retired during its identity read", async () => {
      tmux.addPane("@0");
      const run = vi.fn(async (args: readonly string[]) => {
        const result = tmux.run(args);
        await authority.dispose();
        return result;
      });
      await expect(
        authority.mutateResize(
          request({
            verb: "workspace.pane.resize",
            semanticPaneId: "pane.one",
            axis: "cols",
            cells: 140,
          }),
          () => run,
        ),
      ).rejects.toMatchObject({ code: "workspace_unavailable" });
      expect(run).toHaveBeenCalledTimes(1);
      expect(tmux.calls.some((args) => args[0] === "resize-pane")).toBe(false);
    });

    it("does not retry a retained resize after an uncertain effect", async () => {
      tmux.addPane("@0");
      const run = vi.fn(async (args: readonly string[]) => {
        const result = tmux.run(args);
        if (args[0] === "resize-pane") throw new Error("lost receipt");
        return result;
      });
      await expect(
        authority.mutateResize(
          request({
            verb: "workspace.pane.resize",
            semanticPaneId: "pane.one",
            axis: "cols",
            cells: 140,
          }),
          () => run,
        ),
      ).rejects.toMatchObject({ code: "mutation_unverified" });
      expect(run).toHaveBeenCalledTimes(2);
      expect(tmux.calls.filter((args) => args[0] === "resize-pane")).toHaveLength(1);
    });

    it("reports the CLAMPED size rather than the one that was asked for", async () => {
      split();
      const result = await authority.mutate(
        request({
          verb: "workspace.pane.resize",
          semanticPaneId: "pane.one",
          axis: "cols",
          // Wider than the window can give: tmux keeps a floor for the sibling.
          cells: 4096,
        }),
      );
      // Bug this catches: the result echoes the request, so the view paints a
      // width the layout frame is about to contradict.
      expect(result).toMatchObject({ outcome: "applied", cells: 197 });
    });

    it("reports a resize to the size a pane already has as unchanged", async () => {
      split();
      const result = await authority.mutate(
        request({
          verb: "workspace.pane.resize",
          semanticPaneId: "pane.one",
          axis: "cols",
          cells: 100,
        }),
      );
      expect(result).toMatchObject({ outcome: "unchanged", cells: 100 });
      expect(tmux.calls.some((args) => args[0] === "resize-pane")).toBe(false);
      expect(tmux.calls).toHaveLength(1);
    });

    it("resizes the row axis with -y", async () => {
      split();
      await authority.mutate(
        request({
          verb: "workspace.pane.resize",
          semanticPaneId: "pane.one",
          axis: "rows",
          cells: 20,
        }),
      );
      expect(tmux.calls.find((args) => args[0] === "resize-pane")).toEqual([
        "resize-pane",
        "-t",
        "%0",
        "-y",
        "20",
        ";",
        "display-message",
        "-p",
        "-t",
        "%0",
        "#{pane_height}",
      ]);
    });

    it("refuses a one-pane window, which has no border to move", async () => {
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.resize",
              semanticPaneId: "pane.one",
              axis: "cols",
              cells: 40,
            }),
          ),
        "single_pane_window",
      );
      expect(tmux.calls.some((args) => args[0] === "resize-pane")).toBe(false);
    });

    it("refuses a zoomed window, whose pane size is not the layout's", async () => {
      split();
      tmux.windows[0]!.zoomed = true;
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.resize",
              semanticPaneId: "pane.one",
              axis: "cols",
              cells: 40,
            }),
          ),
        "zoomed_window_refused",
      );
    });

    it("refuses a pane that no longer carries the requested stamp", async () => {
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.resize",
              semanticPaneId: "pane.gone",
              axis: "cols",
              cells: 40,
            }),
          ),
        "pane_not_found",
      );
    });
  });

  describe("swap", () => {
    const split = (): FakePane => {
      const second = tmux.addPane("@0");
      second.options.set("@tmux_ide_pane_id", "pane.split");
      return second;
    };

    it("swaps two semantic panes with exact resolved tmux targets", async () => {
      const second = split();
      expect(tmux.panes.filter((pane) => pane.windowId === "@0").map((pane) => pane.id)).toEqual([
        "%0",
        second.id,
      ]);

      const result = await authority.mutate(
        request({
          verb: "workspace.pane.swap",
          sourceSemanticPaneId: "pane.one",
          targetSemanticPaneId: "pane.split",
        }),
      );

      expect(result).toMatchObject({
        verb: "workspace.pane.swap",
        outcome: "applied",
        sourceSemanticPaneId: "pane.one",
        targetSemanticPaneId: "pane.split",
      });
      expect(tmux.calls.find((args) => args[0] === "swap-pane")).toEqual([
        "swap-pane",
        "-s",
        "%0",
        "-t",
        second.id,
      ]);
      expect(tmux.panes.filter((pane) => pane.windowId === "@0").map((pane) => pane.id)).toEqual([
        second.id,
        "%0",
      ]);
    });

    it("treats dropping a pane on itself as an unchanged mutation", async () => {
      const result = await authority.mutate(
        request({
          verb: "workspace.pane.swap",
          sourceSemanticPaneId: "pane.one",
          targetSemanticPaneId: "pane.one",
        }),
      );
      expect(result).toMatchObject({ verb: "workspace.pane.swap", outcome: "unchanged" });
      expect(tmux.calls.some((args) => args[0] === "swap-pane")).toBe(false);
    });

    it("refuses panes in different windows before invoking tmux", async () => {
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.swap",
              sourceSemanticPaneId: "pane.one",
              targetSemanticPaneId: "pane.two",
            }),
          ),
        "different_window_refused",
      );
      expect(tmux.calls.some((args) => args[0] === "swap-pane")).toBe(false);
    });

    it("refuses a missing target semantic identity", async () => {
      split();
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.swap",
              sourceSemanticPaneId: "pane.one",
              targetSemanticPaneId: "pane.missing",
            }),
          ),
        "pane_not_found",
      );
    });

    it("reports an accepted swap that did not exchange positions as unverified", async () => {
      split();
      tmux.ignoreSwap = true;
      await expectRefusal(
        () =>
          authority.mutate(
            request({
              verb: "workspace.pane.swap",
              sourceSemanticPaneId: "pane.one",
              targetSemanticPaneId: "pane.split",
            }),
          ),
        "mutation_unverified",
      );
    });
  });

  describe("zoom and select", () => {
    it("refuses a cold select before any tmux subprocess or mutation", async () => {
      const cold = new WorkspaceMultiplexerAuthority({
        daemonInstanceId: DAEMON_ID,
        registry,
        io: {
          runTmux: tmux.run,
          canonicalProjectDir: (path) => path,
          isMissingTmuxTarget: (error) => /no such session/u.test(String(error)),
        },
      });
      tmux.calls.length = 0;
      await expectRefusal(
        () => cold.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" })),
        "workspace_unavailable",
      );
      expect(tmux.calls).toEqual([]);
      expect(tmux.windows[0]!.active).toBe(true);
    });

    it("bounds adopted session candidates and evicts the oldest before selection", async () => {
      authority.adoptPaneInventory([
        { sessionName: "work", semanticPaneId: "pane.one", runtimePaneId: "%0", windowId: "@0" },
        ...Array.from({ length: 512 }, (_, index) => ({
          sessionName: `session-${index}`,
          semanticPaneId: `pane-${index}`,
          runtimePaneId: `%${index + 10}`,
          windowId: `@${index + 10}`,
        })),
      ]);
      tmux.calls.length = 0;
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" })),
        "workspace_unavailable",
      );
      expect(tmux.calls).toEqual([]);
    });

    it("wires a trusted A-to-A+B session projection into the first guarded B select", async () => {
      registry.add({ name: "sibling", sessionName: "sibling", projectDir: dir });
      authority.adoptPaneInventory([
        { sessionName: "work", semanticPaneId: "pane.one", runtimePaneId: "%0", windowId: "@0" },
        {
          sessionName: "sibling",
          semanticPaneId: "pane.two",
          runtimePaneId: "%1",
          windowId: "@1",
        },
      ]);
      const onSessionInventory = (
        sessionName: string,
        snapshot: {
          panes: readonly {
            sessionName: string;
            semanticPaneId: string | null;
            runtimePaneId: string;
            windowId: string;
          }[];
        },
      ): boolean => authority.adoptSessionPaneInventory(sessionName, snapshot.panes);
      expect(
        onSessionInventory("work", {
          panes: [
            {
              sessionName: "work",
              semanticPaneId: "pane.one",
              runtimePaneId: "%0",
              windowId: "@0",
            },
            {
              sessionName: "work",
              semanticPaneId: "pane.two",
              runtimePaneId: "%1",
              windowId: "@1",
            },
          ],
        }),
      ).toBe(true);

      tmux.calls.length = 0;
      expect(
        await authority.mutate(
          request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
        ),
      ).toMatchObject({ outcome: "applied" });
      expect(tmux.calls).toHaveLength(1);

      tmux.calls.length = 0;
      expect(
        await authority.mutate(
          request({
            verb: "workspace.pane.select",
            workspaceName: "sibling",
            semanticPaneId: "pane.two",
          }),
        ),
      ).toMatchObject({ outcome: "unchanged" });
      expect(tmux.calls).toHaveLength(1);
    });

    it("invalidates only the target session cache when a scoped projection is malformed", async () => {
      expect(
        authority.adoptSessionPaneInventory("work", [
          { sessionName: "work", semanticPaneId: "pane.two", runtimePaneId: "%1", windowId: "@1" },
          { sessionName: "work", semanticPaneId: "pane.two", runtimePaneId: "%0", windowId: "@0" },
        ]),
      ).toBe(false);

      tmux.calls.length = 0;
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" })),
        "workspace_unavailable",
      );
      expect(tmux.calls).toEqual([]);
    });

    it("zooms and unzooms with the toggle", async () => {
      const zoomed = await authority.mutate(
        request({ verb: "workspace.pane.zoom.toggle", semanticPaneId: "pane.one" }),
      );
      expect(zoomed).toMatchObject({ outcome: "applied", zoomed: true });
      const unzoomed = await authority.mutate(
        request({ verb: "workspace.pane.zoom.toggle", semanticPaneId: "pane.one" }),
      );
      expect(unzoomed).toMatchObject({ outcome: "applied", zoomed: false });
    });

    it("is idempotent when an absolute zoom state is requested twice", async () => {
      const first = await authority.mutate(
        request({
          verb: "workspace.pane.zoom.toggle",
          semanticPaneId: "pane.one",
          desired: "zoomed",
        }),
      );
      const second = await authority.mutate(
        request({
          verb: "workspace.pane.zoom.toggle",
          semanticPaneId: "pane.one",
          desired: "zoomed",
        }),
      );
      expect(first).toMatchObject({ outcome: "applied", zoomed: true });
      expect(second).toMatchObject({ outcome: "unchanged", zoomed: true });
      expect(tmux.windows[0]!.zoomed).toBe(true);
    });

    it("selects the window as well as the pane so an attached client follows", async () => {
      const result = await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
      );
      expect(result).toMatchObject({ outcome: "applied" });
      // Both halves ran, and in the order that leaves the pane active.
      const selection = tmux.calls.find((args) =>
        args.some((argument) => argument.includes("select-window")),
      );
      expect(selection).toBeDefined();
      const guarded = selection!.find((argument) => argument.includes("select-window"))!;
      expect(guarded.indexOf("select-window")).toBeLessThan(guarded.indexOf("select-pane"));
      expect(tmux.windows.find((window) => window.id === "@1")!.active).toBe(true);
      expect(tmux.panes.find((pane) => pane.id === "%1")!.active).toBe(true);
    });

    it("records bounded select subphases only through the optional same-operation timing port", async () => {
      let micros = 0;
      const spans: Array<{ operation: string; start: number; end: number }> = [];
      const result = await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
        {
          nowMicros: () => (micros += 10),
          record: (operation, start, end) => spans.push({ operation, start, end }),
        },
      );
      expect(result).toMatchObject({ outcome: "applied" });
      expect(spans.map(({ operation }) => operation)).toEqual([
        "semantic-pane-inventory-lookup",
        "semantic-pane-resolution",
        "tmux-selection-effect-proof",
      ]);
      expect(spans.every(({ start, end }) => end >= start)).toBe(true);

      expect(
        await authority.mutate(
          request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" }),
          {
            nowMicros: () => (micros += 10),
            record: () => {
              throw new Error("diagnostic sink");
            },
          },
        ),
      ).toMatchObject({ outcome: "applied" });
      expect(
        await authority.mutate(
          request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" }),
          {
            nowMicros: () => {
              throw new Error("diagnostic clock");
            },
            record: () => undefined,
          },
        ),
      ).toMatchObject({ outcome: "unchanged" });
    });

    it("reports selecting the already-focused pane as unchanged", async () => {
      const result = await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" }),
      );
      expect(result).toMatchObject({ outcome: "unchanged" });
    });

    it("uses one guarded tmux subprocess after the authoritative inventory is warm", async () => {
      await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
      );
      tmux.calls.length = 0;
      const result = await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" }),
      );
      expect(result).toMatchObject({ outcome: "applied" });
      expect(tmux.calls).toHaveLength(1);
      expect(tmux.calls[0]).toContain("if-shell");
      expect(tmux.calls[0]).not.toContain("list-panes");
    });

    it("fails closed without selecting when a cached pane identity is remapped", async () => {
      await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
      );
      tmux.panes[0]!.options.set("@tmux_ide_pane_id", "pane.remapped");
      tmux.calls.length = 0;
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" })),
        "mutation_unverified",
      );
      expect(tmux.windows.find((window) => window.id === "@1")!.active).toBe(true);
      expect(tmux.calls).toHaveLength(1);
    });

    it("fails closed without selecting when a second pane duplicates the cached semantic stamp", async () => {
      await authority.mutate(
        request({ verb: "workspace.pane.select", semanticPaneId: "pane.two" }),
      );
      tmux.panes[1]!.options.set("@tmux_ide_pane_id", "pane.one");
      tmux.calls.length = 0;
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" })),
        "mutation_unverified",
      );
      expect(tmux.windows.find((window) => window.id === "@1")!.active).toBe(true);
      expect(tmux.calls).toHaveLength(1);
    });

    it("refuses a pane that no longer carries the requested stamp", async () => {
      tmux.panes[0]!.options.delete("@tmux_ide_pane_id");
      await expectRefusal(
        () =>
          authority.mutate(request({ verb: "workspace.pane.select", semanticPaneId: "pane.one" })),
        "mutation_unverified",
      );
    });
  });

  it("stops admitting verbs once disposed", async () => {
    await authority.dispose();
    await expectRefusal(
      () => authority.mutate(request({ verb: "workspace.session.kill" })),
      "workspace_unavailable",
    );
  });
});

it("parses native birth identity without disturbing legacy or geometry rows", () => {
  const base = "%0\t0\t@0\tpane.one\twin.one\t1\t0\t1\t";
  expect(parseMultiplexerPaneRows(base)[0]).not.toHaveProperty("nativePaneBirthId");
  expect(parseMultiplexerPaneRows(`${base}\t7`)[0]).toMatchObject({ nativePaneBirthId: "7" });
  expect(parseMultiplexerPaneRows(`${base}\t80\t24`)[0]).toMatchObject({ width: 80, height: 24 });
  expect(parseMultiplexerPaneRows(`${base}\t7\t80\t24`)[0]).toMatchObject({
    nativePaneBirthId: "7",
    width: 80,
    height: 24,
  });
  for (const birth of ["", "0"])
    expect(parseMultiplexerPaneRows(`${base}\t${birth}`)[0]).toMatchObject({
      nativePaneBirthId: null,
    });
  for (const birth of ["01", "-1", "18446744073709551616", "nope"])
    expect(() => parseMultiplexerPaneRows(`${base}\t${birth}`)).toThrow();
  expect(() => parseMultiplexerPaneRows(`${base}\t7\n${base}\t8`)).toThrow();
});
