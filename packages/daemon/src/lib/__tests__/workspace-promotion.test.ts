import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Workspace, WorkspacePromoteMutationRequest } from "@tmux-ide/contracts";

import {
  PROMOTION_PROOF_ATTEMPTS,
  WorkspacePromotionAuthority,
  WorkspacePromotionError,
  type WorkspacePromotionIo,
} from "../workspace-promotion.ts";
import { WorkspaceAlreadyExistsError, type AddWorkspaceInput } from "../workspace-registry.ts";
import { fleetSessionIdForName } from "../../command-center/resources/fleet-catalog.ts";
import { tmuxCommandsOf } from "../../../test-support/tmux-batched-commands.ts";
import { TmuxError } from "@tmux-ide/tmux-bridge";

const DAEMON = "20000000-0000-4000-8000-000000000002";
const NOW_SEC = 1_800_000_000;
const NOW_MS = NOW_SEC * 1000;

// ---------------------------------------------------------------------------
// A minimal in-memory tmux server. It renders whatever `-F` format template the
// authority passes by substituting `#{token}` occurrences, so the mock never
// hard-codes the module-private FIELD/SENTINEL layout — the real parser and the
// real format string are exercised end to end.
// ---------------------------------------------------------------------------

interface MockPane {
  id: string;
  active: boolean;
  currentPath: string;
  currentCommand: string;
  options: Map<string, string>;
}
interface MockWindow {
  id: string;
  name: string;
  options: Map<string, string>;
  panes: MockPane[];
}
interface MockSession {
  name: string;
  id: string;
  path: string;
  options: Map<string, string>;
  windows: MockWindow[];
}

class MockTmux {
  readonly sessions: MockSession[] = [];

  session(name: string, id: string, options: Record<string, string> = {}, path = ""): MockSession {
    const session: MockSession = {
      name,
      id,
      path,
      options: new Map(Object.entries(options)),
      windows: [],
    };
    this.sessions.push(session);
    return session;
  }

  window(session: MockSession, id: string, name: string): MockWindow {
    const window: MockWindow = { id, name, options: new Map(), panes: [] };
    session.windows.push(window);
    return window;
  }

  pane(
    window: MockWindow,
    id: string,
    fields: {
      active?: boolean;
      currentPath?: string;
      currentCommand?: string;
      options?: Record<string, string>;
    } = {},
  ): MockPane {
    const pane: MockPane = {
      id,
      active: fields.active ?? false,
      currentPath: fields.currentPath ?? "/tmp/promote-project",
      currentCommand: fields.currentCommand ?? "zsh",
      options: new Map(Object.entries(fields.options ?? {})),
    };
    window.panes.push(pane);
    return pane;
  }

  paneOption(paneId: string): MockPane | null {
    for (const session of this.sessions) {
      for (const window of session.windows) {
        for (const pane of window.panes) if (pane.id === paneId) return pane;
      }
    }
    return null;
  }

  windowOf(windowId: string): { session: MockSession; window: MockWindow } | null {
    for (const session of this.sessions) {
      for (const window of session.windows) {
        if (window.id === windowId) return { session, window };
      }
    }
    return null;
  }

  sessionOf(sessionId: string): MockSession | null {
    return this.sessions.find((session) => session.id === sessionId) ?? null;
  }

  run = (args: readonly string[]): string => {
    const [command] = args;
    if (command === "list-sessions") {
      const format = this.#format(args);
      return this.sessions.map((session) => this.#render(format, { session })).join("\n");
    }
    if (command === "list-panes") {
      const target = this.#target(args);
      const session = this.sessions.find((candidate) => candidate.id === target);
      if (!session) throw new TmuxError("no session", "SESSION_NOT_FOUND");
      const format = this.#format(args);
      const lines: string[] = [];
      for (const [windowIndex, window] of session.windows.entries()) {
        for (const pane of window.panes) {
          lines.push(this.#render(format, { session, window, pane, windowIndex }));
        }
      }
      return lines.join("\n");
    }
    if (command === "set-option") {
      this.#setOption(args);
      return "";
    }
    throw new Error(`unexpected tmux command: ${args.join(" ")}`);
  };

  #target(args: readonly string[]): string {
    const index = args.indexOf("-t");
    return index >= 0 ? args[index + 1]! : "";
  }
  #format(args: readonly string[]): string {
    const index = args.indexOf("-F");
    return index >= 0 ? args[index + 1]! : "";
  }

  #setOption(args: readonly string[]): void {
    const pane = args.includes("-p");
    const window = args.includes("-w");
    const target = this.#target(args);
    const tail = args.slice(args.indexOf("-t") + 2);
    const [option, value] = tail;
    if (option === undefined || value === undefined) throw new Error("bad set-option");
    if (pane) {
      const found = this.paneOption(target);
      if (!found) throw new TmuxError("no pane", "SESSION_NOT_FOUND");
      found.options.set(option, value);
    } else if (window) {
      const found = this.windowOf(target);
      if (!found) throw new TmuxError("no window", "SESSION_NOT_FOUND");
      found.window.options.set(option, value);
    } else {
      const found = this.sessionOf(target);
      if (!found) throw new TmuxError("no session", "SESSION_NOT_FOUND");
      found.options.set(option, value);
    }
  }

  #render(
    format: string,
    ctx: { session: MockSession; window?: MockWindow; pane?: MockPane; windowIndex?: number },
  ): string {
    return format.replace(/#\{([^}]+)\}/gu, (_match, token: string) => this.#token(token, ctx));
  }

  #token(
    token: string,
    ctx: { session: MockSession; window?: MockWindow; pane?: MockPane; windowIndex?: number },
  ): string {
    const { session, window, pane } = ctx;
    switch (token) {
      case "session_name":
        return session.name;
      case "session_id":
        return session.id;
      case "session_path":
        return session.path;
      case "session_windows":
        return String(session.windows.length);
      case "window_index":
        return String(ctx.windowIndex ?? 0);
      case "window_id":
        return window?.id ?? "";
      case "window_name":
        return window?.name ?? "";
      case "window_panes":
        return String(window?.panes.length ?? 0);
      case "pane_id":
        return pane?.id ?? "";
      case "pane_active":
        return pane?.active ? "1" : "0";
      case "pane_current_path":
        return pane?.currentPath ?? "";
      case "pane_current_command":
        return pane?.currentCommand ?? "";
      default:
        break;
    }
    // User option (`@...`) with tmux pane -> window -> session inheritance.
    if (pane?.options.has(token)) return pane.options.get(token)!;
    if (window?.options.has(token)) return window.options.get(token)!;
    if (session.options.has(token)) return session.options.get(token)!;
    return "";
  }
}

class FakeRegistry {
  readonly workspaces: Workspace[] = [];
  readonly volatile = new Set<string>();
  isVolatile(name: string): boolean {
    return this.volatile.has(name);
  }
  persist(name: string): Workspace {
    this.volatile.delete(name);
    return this.workspaces.find((workspace) => workspace.name === name)!;
  }
  list(): Workspace[] {
    return [...this.workspaces];
  }
  add(input: AddWorkspaceInput): Workspace {
    if (this.workspaces.some((workspace) => workspace.name === input.name)) {
      throw new WorkspaceAlreadyExistsError(input.name);
    }
    const workspace: Workspace = {
      name: input.name,
      sessionName: input.sessionName ?? input.name,
      projectDir: input.projectDir,
      ideConfigPath: input.ideConfigPath ?? null,
      configKind: input.configKind,
      configPath: input.configPath,
      hasWorkspaceConfig: input.hasWorkspaceConfig,
      addedAt: new Date(NOW_MS).toISOString(),
    };
    if (input.persistence === "volatile") this.volatile.add(workspace.name);
    this.workspaces.push(workspace);
    return workspace;
  }
}

/** Each command of a batch reaches `runTmux` alone, in order, until one throws. */
function io(
  mock: MockTmux,
  { runTmux = mock.run, ...overrides }: Partial<WorkspacePromotionIo> = {},
): Partial<WorkspacePromotionIo> {
  return {
    runTmux: async (args) => {
      const output: string[] = [];
      for (const command of tmuxCommandsOf(args)) output.push(await runTmux(command));
      return output.filter(Boolean).join("\n");
    },
    canonicalProjectDir: (path) => path,
    now: () => NOW_MS,
    ...overrides,
  };
}

function request(
  sessionId: string,
  overrides: Partial<WorkspacePromoteMutationRequest> = {},
): WorkspacePromoteMutationRequest {
  return {
    operationId: overrides.operationId ?? randomUUID(),
    expectedDaemonInstanceId: overrides.expectedDaemonInstanceId ?? DAEMON,
    intent: overrides.intent ?? { sessionId },
  };
}

/** An adopted, single-window session with one self-reporting agent pane. */
function adoptedAgentSession(
  mock: MockTmux,
  name = "fleet-alpha",
): { name: string; sessionId: string } {
  const session = mock.session(name, "$1", { "@tmux_ide_adopted": "1" });
  const window = mock.window(session, "@1", "claude");
  mock.pane(window, "%1", {
    active: true,
    currentCommand: "claude",
    options: { "@agent_state": `working:${NOW_SEC}`, "@agent_display_name": "Alpha Agent" },
  });
  return { name, sessionId: session.id };
}

describe("WorkspacePromotionAuthority", () => {
  it.each(["off", "bottom"])(
    "preserves an adopted window's %s borders when another client opens it",
    async (border) => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });
      await authority.promote(request(fleetSessionIdForName(name)));
      const window = mock.windowOf("@1")!.window;
      window.options.set("pane-border-status", border);
      window.options.set("pane-border-format", "custom native title");
      mock.pane(window, "%2");
      const result = await authority.promote(request(fleetSessionIdForName(name)));
      expect(result.outcome).toBe("replayed");
      expect(window.options.get("pane-border-status")).toBe(border);
      expect(window.options.get("pane-border-format")).toBe("custom native title");
      expect(mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\./u);
    },
  );
  it.each([
    { session: "adopted", updater: "starts" },
    { session: "adopted", updater: "fails" },
    { session: "ordinary", updater: "starts" },
    { session: "ordinary", updater: "fails" },
  ])("wakes an idle updater for an $session session; it $updater", async ({ session, updater }) => {
    const mock = new MockTmux();
    const { name, sessionId } = adoptedAgentSession(mock);
    const { options } = mock.sessionOf(sessionId)!;
    if (session === "ordinary") options.delete("@tmux_ide_adopted");
    const registry = new FakeRegistry();
    let wakes = 0;
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock, {
        runTmux: (args) => {
          if (args[0] !== "if-shell") return mock.run(args);
          if (args.some((arg) => arg.includes("@tmux_ide_updater_idle"))) {
            wakes += 1;
            if (updater === "fails") throw new TmuxError("no updater", "TMUX_UNAVAILABLE");
          }
          return "";
        },
      }),
    });
    await authority.promote(request(fleetSessionIdForName(name)));
    expect(wakes).toBe(1);
    expect(options.get("@tmux_ide_adopted")).toBe("1");
    expect(registry.list()).toHaveLength(1);
  });
  it("promotes an adopted session: stamps panes, classifies the agent, admits to the registry", async () => {
    const mock = new MockTmux();
    const { name } = adoptedAgentSession(mock);
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const result = await authority.promote(request(fleetSessionIdForName(name)));

    expect(result.outcome).toBe("promoted");
    expect(result.resource.resourceVersion).toBe(1);
    expect(result.resource.workspaceName).toMatch(/^fleet-alpha-[0-9a-f]{32}$/u);
    // Wire-safe: no path or tmux runtime id leaks in the result. The workspace
    // name legitimately embeds the sanitized session basename (as m32 embeds the
    // project basename); only paths and `$`/`%`/`@` runtime ids are forbidden.
    expect(JSON.stringify(result)).not.toMatch(/promote-project|\$[0-9]|%[0-9]|@[0-9]/u);

    const pane = mock.paneOption("%1")!;
    expect(pane.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\.[0-9a-f]{20}$/u);
    expect(pane.options.get("@ide_type")).toBe("agent");
    expect(pane.options.get("@ide_role")).toBe("agent");
    expect(pane.options.get("@ide_name")).toBe("Alpha Agent");

    const window = mock.windowOf("@1")!.window;
    expect(window.options.get("@tmux_ide_window_id")).toMatch(/^window\.promoted\.[0-9a-f]{20}$/u);
    // #548: promotion sets labels only, never an option tmux itself acts on.
    expect([...window.options.keys()].filter((key) => !key.startsWith("@"))).toEqual([]);

    const session = mock.sessionOf("$1")!;
    expect(session.options.get("@tmux_ide_workspace_name")).toBe(result.resource.workspaceName);
    expect(session.options.get("@tmux_ide_workspace_promoted_v1")).toBe("1");
    // The distinct promotion marker is used — never the m32 open marker.
    expect(session.options.has("@tmux_ide_workspace_open_v1")).toBe(false);

    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]).toMatchObject({
      name: result.resource.workspaceName,
      sessionName: name,
      projectDir: "/tmp/promote-project",
      configKind: "none",
    });
  });

  it("replays an identical operation id without a second registry admission", async () => {
    const mock = new MockTmux();
    const { name } = adoptedAgentSession(mock);
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });
    const operationId = randomUUID();

    const first = await authority.promote(request(fleetSessionIdForName(name), { operationId }));
    const second = await authority.promote(request(fleetSessionIdForName(name), { operationId }));

    expect(first.outcome).toBe("promoted");
    expect(second.outcome).toBe("replayed");
    expect(second.resource).toEqual(first.resource);
    expect(registry.list()).toHaveLength(1);
  });

  it("re-promotes an already-registered session as replayed under a fresh operation id", async () => {
    const mock = new MockTmux();
    const { name } = adoptedAgentSession(mock);
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const first = await authority.promote(request(fleetSessionIdForName(name)));
    const second = await authority.promote(request(fleetSessionIdForName(name)));

    expect(first.outcome).toBe("promoted");
    expect(second.outcome).toBe("replayed");
    expect(second.resource.workspaceName).toBe(first.resource.workspaceName);
    expect(registry.list()).toHaveLength(1);
  });

  describe("bounded completed-operation retention", () => {
    it("keeps opening one retained workspace beyond 10,000 requests and repairs new panes", async () => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });
      const sessionId = fleetSessionIdForName(name);
      const first = await authority.promote(request(sessionId));
      const originalStamp = mock.paneOption("%1")!.options.get("@tmux_ide_pane_id");
      for (let index = 1; index <= 10_000; index += 1) {
        if (index === 128 || index === 5_000) {
          mock.pane(mock.windowOf("@1")!.window, `%${index}`);
        }
        const result = await authority.promote(request(sessionId));
        expect(result.resource).toEqual(first.resource);
        expect(result.outcome).toBe("replayed");
      }
      expect(authority.admissionSnapshot()).toMatchObject({
        pending: 0,
        retained: 128,
        retentionLimit: 128,
        retentionMayBlock: false,
      });
      expect(registry.list()).toHaveLength(1);
      expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).toBe(originalStamp);
      for (const id of ["%128", "%5000"]) {
        expect(mock.paneOption(id)!.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\./u);
      }
      await authority.dispose();
    });

    it("bounds successful replay by completion order without refreshing receipts on retry", async () => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const registry = new FakeRegistry();
      let tmuxCalls = 0;
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        maxOperations: 2,
        io: io(mock, {
          runTmux: (args) => {
            tmuxCalls += 1;
            return mock.run(args);
          },
        }),
      });
      const first = request(fleetSessionIdForName(name));
      const second = request(fleetSessionIdForName(name));
      const original = await authority.promote(first);
      await authority.promote(second);
      const beforeRetry = tmuxCalls;
      await expect(authority.promote(first)).resolves.toMatchObject({ outcome: "replayed" });
      expect(tmuxCalls).toBe(beforeRetry);
      await authority.promote(request(fleetSessionIdForName(name)));
      // Retrying the oldest receipt did not keep it in the two-result window.
      // An expired identical request must re-read current truth and repair panes.
      mock.pane(mock.windowOf("@1")!.window, "%2");
      const beforeExpiredRetry = tmuxCalls;
      await expect(authority.promote(first)).resolves.toMatchObject({
        outcome: "replayed",
        resource: original.resource,
      });
      expect(tmuxCalls).toBeGreaterThan(beforeExpiredRetry);
      expect(mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\./u);
      const beforeConflict = tmuxCalls;
      await expect(
        authority.promote({ ...first, intent: { sessionId: fleetSessionIdForName("other") } }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
      expect(tmuxCalls).toBe(beforeConflict);
      expect(registry.list()).toHaveLength(1);
    });

    it("keeps failure replay separate from successful retention and admits later repair", async () => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const registry = new FakeRegistry();
      let stampingFails = true;
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        maxOperations: 1,
        io: io(mock, {
          runTmux: (args) => {
            if (stampingFails && args[0] === "set-option") {
              throw new TmuxError("injected stamp failure", "TMUX_UNAVAILABLE");
            }
            return mock.run(args);
          },
        }),
      });
      const failed = request(fleetSessionIdForName(name));
      const error = await authority.promote(failed).catch((error: unknown) => error);
      expect(error).toMatchObject({ code: "stamp_failed" });
      expect(registry.list()).toHaveLength(0);
      stampingFails = false;
      for (let index = 0; index < 3; index += 1) {
        await authority.promote(request(fleetSessionIdForName(name)));
      }
      await expect(authority.promote(failed)).rejects.toBe(error);
      await expect(
        authority.promote({ ...failed, intent: { sessionId: fleetSessionIdForName("other") } }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
      // Failures have their own bounded window; none consumes pending admission.
      for (let index = 0; index < 64; index += 1) {
        await expect(
          authority.promote(request(fleetSessionIdForName("missing"))),
        ).rejects.toMatchObject({ code: "session_not_found" });
      }
      await expect(authority.promote(failed)).resolves.toMatchObject({ outcome: "replayed" });
      expect(registry.list()).toHaveLength(1);
    });

    it("still bounds queued work and releases admission after completion and disposal", async () => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry: new FakeRegistry(),
        maxOperations: 1,
        maxPendingOperations: 1,
        io: io(mock),
      });
      const first = authority.promote(request(fleetSessionIdForName(name)));
      await expect(authority.promote(request(fleetSessionIdForName(name)))).rejects.toMatchObject({
        code: "operation_capacity",
        context: { reason: "admission_queue_full" },
      });
      await first;
      await expect(authority.promote(request(fleetSessionIdForName(name)))).resolves.toMatchObject({
        outcome: "replayed",
      });
      const queued = authority.promote(request(fleetSessionIdForName(name)));
      const disposed = authority.dispose();
      await expect(queued).rejects.toMatchObject({ context: { reason: "authority_disposed" } });
      await disposed;
      await expect(authority.promote(request(fleetSessionIdForName(name)))).rejects.toMatchObject({
        context: { reason: "authority_disposed" },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Reconciliation. A registry entry is keyed by session NAME and lives on disk,
  // so it outlives the tmux server; the pane-local stamps do not. A session
  // re-created under a registered name is therefore registered AND unstamped —
  // every pane resolves to `missing-semantic-stamp` and no attachment path
  // works. Promotion is the app's only repair verb for that state.
  // ---------------------------------------------------------------------------
  describe("already-registered session reconciliation", () => {
    /** A registered workspace whose live session carries no pane/window stamps. */
    function registeredButUnstamped(
      mock: MockTmux,
      registry: FakeRegistry,
      name = "fleet-revived",
      adopted = true,
    ) {
      const session = mock.session(name, "$1", adopted ? { "@tmux_ide_adopted": "1" } : {});
      const w1 = mock.window(session, "@1", "agent");
      mock.pane(w1, "%0", { active: true, currentCommand: "claude" });
      const w2 = mock.window(session, "@2", "work");
      mock.pane(w2, "%1", { currentCommand: "zsh" });
      mock.pane(w2, "%2", { currentCommand: "vim" });
      const workspace = registry.add({
        name: `${name}-existing`,
        sessionName: name,
        projectDir: "/tmp/promote-project",
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
      });
      return { name, workspace };
    }

    it("re-stamps the panes and windows of a registered session that lost its stamps", async () => {
      const mock = new MockTmux();
      const registry = new FakeRegistry();
      const { name, workspace } = registeredButUnstamped(mock, registry);
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });

      const result = await authority.promote(request(fleetSessionIdForName(name)));

      // Idempotent outcome against the EXISTING workspace, no second admission.
      expect(result.outcome).toBe("replayed");
      expect(result.resource.workspaceName).toBe(workspace.name);
      expect(registry.list()).toHaveLength(1);

      // Every pane now carries a durable stamp and `@ide_*` presentation.
      for (const paneId of ["%0", "%1", "%2"]) {
        expect(mock.paneOption(paneId)!.options.get("@tmux_ide_pane_id")).toMatch(
          /^pane\.promoted\.[0-9a-f]{20}$/u,
        );
      }
      expect(mock.paneOption("%0")!.options.get("@ide_type")).toBe("agent");
      expect(mock.paneOption("%1")!.options.get("@ide_name")).toBe("Terminal");
      // Stamps are unique per pane, so the catalog sees no duplicate binding.
      const stamps = ["%0", "%1", "%2"].map(
        (paneId) => mock.paneOption(paneId)!.options.get("@tmux_ide_pane_id")!,
      );
      expect(new Set(stamps).size).toBe(3);

      // Both windows carry a durable, distinct window stamp — the multi-pane
      // window is unattachable without one.
      const windowStamps = ["@1", "@2"].map(
        (windowId) => mock.windowOf(windowId)!.window.options.get("@tmux_ide_window_id")!,
      );
      for (const stamp of windowStamps) expect(stamp).toMatch(/^window\.promoted\.[0-9a-f]{20}$/u);
      expect(new Set(windowStamps).size).toBe(2);
      for (const windowId of ["@1", "@2"]) {
        const options = mock.windowOf(windowId)!.window.options;
        expect([...options.keys()].filter((key) => !key.startsWith("@"))).toEqual([]);
      }
    });

    it("never writes promotion provenance onto an already-registered session", async () => {
      const mock = new MockTmux();
      const registry = new FakeRegistry();
      const { name } = registeredButUnstamped(mock, registry);
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });

      await authority.promote(request(fleetSessionIdForName(name)));

      // The workspace was admitted by another path (m32 open, or an earlier
      // promotion). Reconciliation repairs pane identity only; it must not
      // claim the session's provenance or rewrite its workspace name.
      const session = mock.sessionOf("$1")!;
      expect(session.options.has("@tmux_ide_workspace_promoted_v1")).toBe(false);
      expect(session.options.has("@tmux_ide_workspace_name")).toBe(false);
      expect(session.options.has("@tmux_ide_workspace_promote_operation")).toBe(false);
    });

    it("fleet-enrolls a registered ordinary session without claiming promotion provenance", async () => {
      const mock = new MockTmux();
      const registry = new FakeRegistry();
      const { name } = registeredButUnstamped(mock, registry, "fleet-unenrolled", false);
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });

      const result = await authority.promote(request(fleetSessionIdForName(name)));

      expect(result.outcome).toBe("replayed");
      expect(registry.list()).toHaveLength(1);
      const session = mock.sessionOf("$1")!;
      expect(session.options.get("@tmux_ide_adopted")).toBe("1");
      expect(session.options.has("@tmux_ide_workspace_promoted_v1")).toBe(false);
      expect(session.options.has("@tmux_ide_workspace_name")).toBe(false);
      expect(session.options.has("@tmux_ide_workspace_promote_operation")).toBe(false);
    });

    it("leaves an already-stamped registered session byte-identical", async () => {
      const mock = new MockTmux();
      const { name } = adoptedAgentSession(mock);
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });

      const first = await authority.promote(request(fleetSessionIdForName(name)));
      const stamp = mock.paneOption("%1")!.options.get("@tmux_ide_pane_id");
      const second = await authority.promote(request(fleetSessionIdForName(name)));

      expect(second.outcome).toBe("replayed");
      expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).toBe(stamp);
      expect(first.resource.workspaceName).toBe(second.resource.workspaceName);
    });

    it("surfaces a typed verdict when reconciliation cannot make the session attachable", async () => {
      const mock = new MockTmux();
      const registry = new FakeRegistry();
      const session = mock.session("fleet-collided", "$1", { "@tmux_ide_adopted": "1" });
      const window = mock.window(session, "@1", "split");
      // Two panes claiming ONE semantic identity: both stamps are locally valid,
      // so reconciliation preserves them and the catalog rejects the inventory.
      for (const paneId of ["%1", "%2"]) {
        mock.pane(window, paneId, {
          active: paneId === "%1",
          currentCommand: "zsh",
          options: { "@tmux_ide_pane_id": "pane.workspace.collision" },
        });
      }
      registry.add({
        name: "fleet-collided-existing",
        sessionName: "fleet-collided",
        projectDir: "/tmp/promote-project",
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
      });
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock),
      });

      await expect(
        authority.promote(request(fleetSessionIdForName("fleet-collided"))),
      ).rejects.toMatchObject({
        code: "promotion_verification_failed",
        context: { reason: "semantic_pane_catalog_rejected_inventory" },
      });
    });
  });

  it("preserves an existing valid pane stamp and only stamps the unstamped pane", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-mixed", "$1", { "@tmux_ide_adopted": "1" });
    const w1 = mock.window(session, "@1", "editor");
    mock.pane(w1, "%1", {
      active: true,
      currentCommand: "claude",
      options: {
        "@tmux_ide_pane_id": "pane.workspace.deadbeefdeadbeefdeadbeefdeadbeef",
        "@ide_type": "agent",
        "@ide_role": "lead",
        "@ide_name": "Existing",
      },
    });
    const w2 = mock.window(session, "@2", "shell");
    mock.pane(w2, "%2", { currentCommand: "zsh" });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const result = await authority.promote(request(fleetSessionIdForName("fleet-mixed")));

    expect(result.outcome).toBe("promoted");
    // The valid stamp and its metadata are untouched.
    expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).toBe(
      "pane.workspace.deadbeefdeadbeefdeadbeefdeadbeef",
    );
    expect(mock.paneOption("%1")!.options.get("@ide_role")).toBe("lead");
    // The unstamped shell pane gets a fresh stamp and shell defaults.
    expect(mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(
      /^pane\.promoted\.[0-9a-f]{20}$/u,
    );
    expect(mock.paneOption("%2")!.options.get("@ide_type")).toBe("shell");
    expect(mock.paneOption("%2")!.options.get("@ide_name")).toBe("Terminal");
  });

  it("explicitly promotes a previously discovered volatile session without changing its identity", async () => {
    const mock = new MockTmux();
    const session = mock.session("discovered", "$1");
    const window = mock.window(session, "@1", "shell");
    mock.pane(window, "%1", { active: true });
    const registry = new FakeRegistry();
    registry.add({
      name: session.name,
      sessionName: session.name,
      projectDir: "/tmp/promote-project",
      persistence: "volatile",
    });
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName(session.name))),
    ).resolves.toMatchObject({ outcome: "promoted", resource: { workspaceName: session.name } });
    expect(session.options.get("@tmux_ide_workspace_promoted_v1")).toBe("1");
    expect(session.options.get("@tmux_ide_workspace_name")).toBe(session.name);
    expect(registry.isVolatile(session.name)).toBe(false);
    expect(registry.list()).toHaveLength(1);
    await expect(
      authority.promote(request(fleetSessionIdForName(session.name))),
    ).resolves.toMatchObject({ outcome: "replayed" });
  });

  it.each([false, true])(
    "reconciles catalog admission racing promotion, stamp failure=%s",
    async (failReconciliation) => {
      const mock = new MockTmux();
      const session = mock.session("fleet-race", "$1", { "@tmux_ide_adopted": "1" });
      const window = mock.window(session, "@1", "shared");
      mock.pane(window, "%1", { active: true });
      const registry = new FakeRegistry();
      let discovered: Workspace | undefined;
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock, {
          runTmux: async (args) => {
            if (
              failReconciliation &&
              args.includes("@tmux_ide_workspace_name") &&
              args.at(-1) === session.name
            ) {
              throw new Error("injected stamp failure");
            }
            const result = mock.run(args);
            if (
              !discovered &&
              args[0] === "set-option" &&
              args.includes("@tmux_ide_workspace_promoted_v1")
            ) {
              discovered = registry.add({
                name: session.name,
                sessionName: session.name,
                projectDir: "/tmp/promote-project",
                persistence: "volatile",
              });
            }
            return result;
          },
        }),
      });
      if (failReconciliation) {
        await expect(
          authority.promote(request(fleetSessionIdForName(session.name))),
        ).rejects.toMatchObject({ code: "stamp_failed" });
        expect(registry.list()).toEqual([discovered]);
        return;
      }
      const result = await authority.promote(request(fleetSessionIdForName(session.name)));
      expect(result).toMatchObject({
        outcome: "promoted",
        resource: { workspaceName: session.name },
      });
      expect(registry.list()).toEqual([discovered]);
      expect(session.options.get("@tmux_ide_workspace_name")).toBe(session.name);
      expect(registry.isVolatile(session.name)).toBe(false);
      await expect(
        authority.promote(request(fleetSessionIdForName(session.name))),
      ).resolves.toMatchObject({ resource: { workspaceName: session.name } });
      expect(registry.list()).toHaveLength(1);
    },
  );

  it("admits duplicate window links while stamping each shared backing pane only once", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-linked", "$1", { "@tmux_ide_adopted": "1" });
    const window = mock.window(session, "@1", "shared");
    mock.pane(window, "%1", { active: true });
    mock.pane(window, "%2");
    session.windows.push(window);
    const registry = new FakeRegistry();
    const commands: string[][] = [];
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock, {
        runTmux: (args) => {
          commands.push([...args]);
          return mock.run(args);
        },
      }),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName(session.name))),
    ).resolves.toMatchObject({ outcome: "promoted" });
    expect(registry.list()).toHaveLength(1);
    expect(
      commands.filter((args) => args[0] === "set-option" && args.includes("@tmux_ide_pane_id")),
    ).toHaveLength(2);
    const stamps = window.panes.map((pane) => pane.options.get("@tmux_ide_pane_id"));
    await expect(
      authority.promote(request(fleetSessionIdForName(session.name))),
    ).resolves.toMatchObject({ outcome: "replayed" });
    expect(window.panes.map((pane) => pane.options.get("@tmux_ide_pane_id"))).toEqual(stamps);
  });

  it.each([
    "same-index",
    "different-backing",
    "different-semantic-window",
    "different-pane-membership",
  ])("rejects conflicting linked inventory: %s", async (conflict) => {
    const mock = new MockTmux();
    const session = mock.session("fleet-conflict", "$1", { "@tmux_ide_adopted": "1" });
    const window = mock.window(session, "@1", "shared");
    mock.pane(window, "%1", { active: true });
    session.windows.push(window);
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock, {
        runTmux: (args) => {
          const output = mock.run(args);
          const format = args[args.indexOf("-F") + 1] ?? "";
          if (args[0] !== "list-panes" || !format.includes("#{window_index}")) return output;
          const rows = output.split("\n");
          const field = format.slice("#{session_id}".length, format.indexOf("#{window_id}"));
          const second = rows[1]!.split(field);
          const at = (fact: string) => format.split(field).indexOf(`#{${fact}}`);
          if (conflict === "same-index") second[at("window_index")] = "0";
          if (conflict === "different-backing") second[at("window_id")] = "@99";
          if (conflict === "different-semantic-window")
            second[at("@tmux_ide_window_id")] = "window.other";
          if (conflict === "different-pane-membership") {
            second[at("pane_id")] = "%99";
            second[at("@tmux_ide_pane_id")] = "pane.other";
          }
          rows[1] = second.join(field);
          return rows.join("\n");
        },
      }),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName(session.name))),
    ).rejects.toMatchObject({
      code: "promotion_verification_failed",
      context: { reason: "inconsistent_tmux_topology" },
    });
    expect(registry.list()).toHaveLength(0);
  });

  it("promotes a multi-pane window (attachability is left to the attach-time catalog)", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-split", "$1", { "@tmux_ide_adopted": "1" });
    const window = mock.window(session, "@1", "split");
    mock.pane(window, "%1", { active: true, currentCommand: "zsh" });
    mock.pane(window, "%2", { currentCommand: "vim" });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const result = await authority.promote(request(fleetSessionIdForName("fleet-split")));

    expect(result.outcome).toBe("promoted");
    expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\./u);
    expect(mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(/^pane\.promoted\./u);
    // Distinct panes get distinct stamps within the same window.
    expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).not.toBe(
      mock.paneOption("%2")!.options.get("@tmux_ide_pane_id"),
    );
    // Both panes share one window stamp.
    expect(mock.paneOption("%1")!.options.get("@tmux_ide_pane_id")).toBeDefined();
    expect(mock.windowOf("@1")!.window.options.get("@tmux_ide_window_id")).toMatch(
      /^window\.promoted\./u,
    );
    expect(registry.list()).toHaveLength(1);
  });

  it("sanitizes a hostile agent display name into a clean @ide_name", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-hostile", "$1", { "@tmux_ide_adopted": "1" });
    const window = mock.window(session, "@1", "agent");
    mock.pane(window, "%1", {
      active: true,
      currentCommand: "claude",
      options: {
        "@agent_state": `working:${NOW_SEC}`,
        "@agent_display_name": "\u001b[31m\u0007Danger\u0001Bot\t\t",
      },
    });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const result = await authority.promote(request(fleetSessionIdForName("fleet-hostile")));

    expect(result.outcome).toBe("promoted");
    const name = mock.paneOption("%1")!.options.get("@ide_name")!;
    expect(name.length).toBeGreaterThan(0);
    // No control characters or DEL survive into the durable stamp.
    expect([...name].every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127)).toBe(true);
  });

  it("rejects an unknown fleet session id as session_not_found", async () => {
    const mock = new MockTmux();
    adoptedAgentSession(mock);
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry: new FakeRegistry(),
      io: io(mock),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName("no-such-session"))),
    ).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("promotes and fleet-enrolls an ordinary non-adopted live session", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-unadopted", "$1");
    const window = mock.window(session, "@1", "shell");
    mock.pane(window, "%1", { active: true });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    const result = await authority.promote(request(fleetSessionIdForName("fleet-unadopted")));

    expect(result.outcome).toBe("promoted");
    expect(result.resource.workspaceName).toMatch(/^fleet-unadopted-[0-9a-f]{32}$/u);
    expect(registry.list()).toEqual([
      expect.objectContaining({
        name: result.resource.workspaceName,
        sessionName: "fleet-unadopted",
      }),
    ]);
    expect(mock.sessionOf("$1")!.options.get("@tmux_ide_adopted")).toBe("1");
  });

  // CI, PR #381: a session opened while another client was splitting panes
  // answered 503. The proof reads the inventory twice; the second read
  // differed and the promotion was refused outright.
  describe("an inventory that changes during the proof", () => {
    /** Promotion of a one-pane session; `onProofRead(n)` runs before the n-th proof read. */
    function racing(onProofRead: (read: number, mock: MockTmux) => void) {
      const mock = new MockTmux();
      const session = mock.session("fleet-busy", "$1");
      const window = mock.window(session, "@1", "main");
      mock.pane(window, "%1", { active: true, currentCommand: "zsh" });
      let proofReads = 0;
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock, {
          runTmux: async (args) => {
            const format = args[args.indexOf("-F") + 1] ?? "";
            if (args[0] === "list-panes" && format.includes("#{window_index}")) {
              proofReads += 1;
              onProofRead(proofReads, mock);
            }
            return mock.run(args);
          },
        }),
      });
      return { mock, window, registry, authority, proofReads: () => proofReads };
    }

    it("is proved again, and the pane that appeared is stamped like the others", async () => {
      const r = racing((read, mock) => {
        // Another client splits the window between the two reads of the first proof.
        if (read === 2) mock.pane(mock.windowOf("@1")!.window, "%2", { currentCommand: "zsh" });
      });
      const result = await r.authority.promote(request(fleetSessionIdForName("fleet-busy")));
      expect(result.outcome).toBe("promoted");
      expect(r.registry.list()).toHaveLength(1);
      // One failed proof (2 reads), one good one (2 reads).
      expect(r.proofReads()).toBe(4);
      expect(r.mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(
        /^pane\.promoted\.[0-9a-f]{20}$/u,
      );
    });

    it("is proved again for a session of a registered name too", async () => {
      const r = racing((read, mock) => {
        if (read === 2) mock.pane(mock.windowOf("@1")!.window, "%2", { currentCommand: "zsh" });
      });
      r.registry.add({
        name: "fleet-busy",
        sessionName: "fleet-busy",
        projectDir: "/projects/busy",
      } as AddWorkspaceInput);
      const result = await r.authority.promote(request(fleetSessionIdForName("fleet-busy")));
      expect(result.outcome).toBe("replayed");
      expect(r.proofReads()).toBe(4);
      expect(r.mock.paneOption("%2")!.options.get("@tmux_ide_pane_id")).toMatch(
        /^pane\.promoted\.[0-9a-f]{20}$/u,
      );
      expect(r.mock.sessionOf("$1")!.options.has("@tmux_ide_workspace_promoted_v1")).toBe(false);
    });

    it("is refused after a bounded number of proofs when it never holds still", async () => {
      let next = 2;
      const r = racing((read, mock) => {
        if (read % 2 === 0)
          mock.pane(mock.windowOf("@1")!.window, `%${next++}`, { currentCommand: "zsh" });
      });
      await expect(
        r.authority.promote(request(fleetSessionIdForName("fleet-busy"))),
      ).rejects.toMatchObject({
        code: "promotion_verification_failed",
        context: { reason: "inventory_changed_during_proof" },
      });
      expect(r.proofReads()).toBe(PROMOTION_PROOF_ATTEMPTS * 2);
      expect(r.registry.list()).toHaveLength(0);
    });

    // tmux gives a new window the name of the program its shell starts, a
    // moment later, so this happened to about one new session in twenty.
    it.each([
      ["a new session", false],
      ["a session of a registered name", true],
    ])("opens %s at once when only names and places change", async (_what, registered) => {
      const r = racing((read, mock) => {
        if (read !== 2) return;
        const session = mock.sessionOf("$1")!;
        for (const window of session.windows) window.name = `renamed ${window.id}`;
        session.windows.reverse();
        mock.paneOption("%1")!.currentCommand = "node";
        mock.paneOption("%1")!.options.set("@ide_name", "renamed");
      });
      const second = r.mock.window(r.mock.sessionOf("$1")!, "@2", "logs");
      r.mock.pane(second, "%2", { active: true, currentCommand: "tail" });
      if (registered)
        r.registry.add({
          name: "fleet-busy",
          sessionName: "fleet-busy",
          projectDir: "/projects/busy",
        } as AddWorkspaceInput);
      const result = await r.authority.promote(request(fleetSessionIdForName("fleet-busy")));
      expect(result.outcome).toBe(registered ? "replayed" : "promoted");
      expect(r.proofReads()).toBe(2);
    });

    it.each([
      ["window", (mock: MockTmux) => (mock.windowOf("@1")!.window.id = "@9")],
      ["pane", (mock: MockTmux) => (mock.paneOption("%1")!.id = "%9")],
      [
        "pane stamp",
        (mock: MockTmux) =>
          mock.paneOption("%1")!.options.set("@tmux_ide_pane_id", "pane.workspace.other"),
      ],
      [
        "window stamp",
        (mock: MockTmux) =>
          mock.windowOf("@1")!.window.options.set("@tmux_ide_window_id", "window.promoted.other"),
      ],
    ])("proves again when a %s is another one", async (_what, change) => {
      const r = racing((read, mock) => {
        if (read === 2) change(mock);
      });
      await r.authority.promote(request(fleetSessionIdForName("fleet-busy")));
      expect(r.proofReads()).toBe(4);
    });

    it("does not prove again for a refusal that another try cannot change", async () => {
      const mock = new MockTmux();
      const session = mock.session("fleet-unverified", "$1");
      const window = mock.window(session, "@1", "split");
      for (const paneId of ["%1", "%2"])
        mock.pane(window, paneId, {
          active: paneId === "%1",
          options: { "@tmux_ide_pane_id": "pane.workspace.collision" },
        });
      let proofReads = 0;
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry: new FakeRegistry(),
        io: io(mock, {
          runTmux: async (args) => {
            const format = args[args.indexOf("-F") + 1] ?? "";
            if (args[0] === "list-panes" && format.includes("#{window_index}")) proofReads += 1;
            return mock.run(args);
          },
        }),
      });
      await expect(
        authority.promote(request(fleetSessionIdForName("fleet-unverified"))),
      ).rejects.toMatchObject({ code: "promotion_verification_failed" });
      expect(proofReads).toBe(2);
    });
  });

  it("refuses a window that kept no stamp, though tmux took the command", async () => {
    const mock = new MockTmux();
    const window = mock.window(mock.session("fleet-unstamped", "$1"), "@1", "main");
    mock.pane(window, "%1", { active: true });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock, {
        runTmux: (args) => (args.includes("@tmux_ide_window_id") ? "" : mock.run(args)),
      }),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName("fleet-unstamped"))),
    ).rejects.toMatchObject({ context: { reason: "missing_window_stamp" } });
    expect(registry.list()).toHaveLength(0);
  });

  it.each(["@1", "window.workspace.one"])(
    "writes nothing when one pane is listed as two: %s differs",
    async (differs) => {
      const mock = new MockTmux();
      const session = mock.session("fleet-twofold", "$1");
      const window = mock.window(session, "@1", "main");
      window.options.set("@tmux_ide_window_id", "window.workspace.one");
      mock.pane(window, "%1", { active: true });
      session.windows.push(window);
      const writes: string[] = [];
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry: new FakeRegistry(),
        io: io(mock, {
          runTmux: (args) => {
            if (args[0] === "set-option") writes.push(args.join(" "));
            const rows = mock.run(args).split("\n");
            if (args[0] === "list-panes") rows[1] = rows[1]!.replace(differs, `${differs}9`);
            return rows.join("\n");
          },
        }),
      });
      await expect(
        authority.promote(request(fleetSessionIdForName("fleet-twofold"))),
      ).rejects.toMatchObject({ context: { reason: "inconsistent_tmux_topology" } });
      expect(writes).toEqual([]);
    },
  );

  it("opens a linked window whose program changes while tmux lists it", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-linked", "$1");
    const window = mock.window(session, "@1", "main");
    mock.pane(window, "%1", { active: true, currentCommand: "zsh" });
    session.windows.push(window);
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry: new FakeRegistry(),
      io: io(mock, {
        // The second link's row is the later one: tmux asks for the program anew.
        runTmux: (args) => {
          const output = mock.run(args);
          return args[0] === "list-panes" ? output.replace(/zsh(?![\s\S]*zsh)/u, "node") : output;
        },
      }),
    });
    const result = await authority.promote(request(fleetSessionIdForName("fleet-linked")));
    expect(result.outcome).toBe("promoted");
  });

  it("refuses two windows that carry one stamp", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-copied", "$1");
    for (const [index, id] of ["@1", "@2"].entries()) {
      const window = mock.window(session, id, "main");
      window.options.set("@tmux_ide_window_id", "window.promoted.copied");
      mock.pane(window, `%${index + 1}`, { active: true });
    }
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });
    await expect(
      authority.promote(request(fleetSessionIdForName("fleet-copied"))),
    ).rejects.toMatchObject({ context: { reason: "inconsistent_tmux_topology" } });
    expect(registry.list()).toHaveLength(0);
  });

  it("does not publish fleet enrollment when terminal verification fails", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-unverified", "$1");
    const window = mock.window(session, "@1", "split");
    for (const paneId of ["%1", "%2"]) {
      mock.pane(window, paneId, {
        active: paneId === "%1",
        options: { "@tmux_ide_pane_id": "pane.workspace.collision" },
      });
    }
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    await expect(
      authority.promote(request(fleetSessionIdForName("fleet-unverified"))),
    ).rejects.toMatchObject({ code: "promotion_verification_failed" });
    expect(mock.sessionOf("$1")!.options.has("@tmux_ide_adopted")).toBe(false);
    expect(registry.list()).toHaveLength(0);
  });

  it("keeps verified fleet enrollment when registry admission fails so a fresh retry can finish", async () => {
    const mock = new MockTmux();
    const session = mock.session("fleet-retry", "$1");
    const window = mock.window(session, "@1", "shell");
    mock.pane(window, "%1", { active: true });
    class FailsOnceRegistry extends FakeRegistry {
      failuresRemaining = 1;
      override add(input: AddWorkspaceInput): Workspace {
        if (this.failuresRemaining-- > 0) throw new Error("injected registry failure");
        return super.add(input);
      }
    }
    const registry = new FailsOnceRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });

    await expect(
      authority.promote(request(fleetSessionIdForName("fleet-retry"))),
    ).rejects.toMatchObject({ code: "promotion_verification_failed" });
    expect(registry.list()).toEqual([]);
    expect(mock.sessionOf("$1")!.options.get("@tmux_ide_adopted")).toBe("1");

    const retry = await authority.promote(request(fleetSessionIdForName("fleet-retry")));
    expect(retry.outcome).toBe("promoted");
    expect(registry.list()).toHaveLength(1);
  });

  it.each(["zz-scratch", "_tmux-ide-dev-keeper"])(
    "refuses to promote internal session %s",
    async (name) => {
      const mock = new MockTmux();
      const session = mock.session(name, "$1", { "@tmux_ide_adopted": "1" });
      const window = mock.window(session, "@1", "shell");
      mock.pane(window, "%1", { active: true });
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry: new FakeRegistry(),
        io: io(mock),
      });
      await expect(authority.promote(request(fleetSessionIdForName(name)))).rejects.toMatchObject({
        code: "session_internal",
      });
    },
  );

  it("rejects a daemon generation mismatch", async () => {
    const mock = new MockTmux();
    const { name } = adoptedAgentSession(mock);
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry: new FakeRegistry(),
      io: io(mock),
    });
    await expect(
      authority.promote(
        request(fleetSessionIdForName(name), {
          expectedDaemonInstanceId: "30000000-0000-4000-8000-000000000003",
        }),
      ),
    ).rejects.toMatchObject({ code: "daemon_instance_mismatch" });
  });

  it("rejects a reused operation id carrying a different intent", async () => {
    const mock = new MockTmux();
    adoptedAgentSession(mock, "fleet-a");
    const other = mock.session("fleet-b", "$2", { "@tmux_ide_adopted": "1" });
    const window = mock.window(other, "@2", "shell");
    mock.pane(window, "%2", { active: true });
    const registry = new FakeRegistry();
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock),
    });
    const operationId = randomUUID();
    await authority.promote(request(fleetSessionIdForName("fleet-a"), { operationId }));
    await expect(
      authority.promote(request(fleetSessionIdForName("fleet-b"), { operationId })),
    ).rejects.toMatchObject({ code: "operation_conflict" });
  });

  it("leaves the session harmless when stamping fails mid-flight (no registry entry)", async () => {
    const mock = new MockTmux();
    const { name } = adoptedAgentSession(mock);
    const registry = new FakeRegistry();
    let calls = 0;
    const failingRun: WorkspacePromotionIo["runTmux"] = (args) => {
      if (args[0] === "set-option") {
        calls += 1;
        if (calls === 1) throw new TmuxError("boom", "TMUX_UNAVAILABLE");
      }
      return mock.run(args);
    };
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: io(mock, { runTmux: failingRun }),
    });

    await expect(authority.promote(request(fleetSessionIdForName(name)))).rejects.toBeInstanceOf(
      WorkspacePromotionError,
    );
    // Additive-failure contract: no registry admission on a mid-flight failure.
    expect(registry.list()).toHaveLength(0);
  });

  // Real fleets constantly contain panes whose cwd is a DELETED directory (a
  // pruned git worktree). A dead pane cwd must never block promotion; the
  // project root resolves from the first live candidate instead.
  describe("project directory resolution across dead cwds", () => {
    const created: string[] = [];
    const liveDir = (): string => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "promote-cwd-")));
      created.push(dir);
      return dir;
    };
    const deadDir = (): string => join(tmpdir(), `promote-pruned-${randomUUID()}`);
    const realCanonical = (path: string): string => {
      const canonical = realpathSync(path);
      if (!statSync(canonical).isDirectory()) throw new Error("project root is not a directory");
      return canonical;
    };
    afterEach(() => {
      while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true });
    });

    it("(a) resolves the tmux session_path when a pane cwd is a deleted directory", async () => {
      const root = liveDir();
      const mock = new MockTmux();
      const session = mock.session("fleet-live-root", "$1", { "@tmux_ide_adopted": "1" }, root);
      const window = mock.window(session, "@1", "editor");
      mock.pane(window, "%1", { active: true, currentPath: deadDir(), currentCommand: "claude" });
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock, { canonicalProjectDir: realCanonical }),
      });

      const result = await authority.promote(request(fleetSessionIdForName("fleet-live-root")));

      expect(result.outcome).toBe("promoted");
      expect(registry.list()[0]!.projectDir).toBe(root);
    });

    it("(b) falls back to the first live pane cwd when session_path is dead", async () => {
      const paneDir = liveDir();
      const mock = new MockTmux();
      const session = mock.session(
        "fleet-dead-root",
        "$1",
        { "@tmux_ide_adopted": "1" },
        deadDir(),
      );
      const window = mock.window(session, "@1", "split");
      // The active pane's cwd is dead too; a later pane still lives.
      mock.pane(window, "%1", { active: true, currentPath: deadDir(), currentCommand: "zsh" });
      mock.pane(window, "%2", { currentPath: paneDir, currentCommand: "vim" });
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock, { canonicalProjectDir: realCanonical }),
      });

      const result = await authority.promote(request(fleetSessionIdForName("fleet-dead-root")));

      expect(result.outcome).toBe("promoted");
      expect(registry.list()[0]!.projectDir).toBe(paneDir);
    });

    it("(c) fails project_directory_unavailable only when nothing resolves", async () => {
      const mock = new MockTmux();
      const session = mock.session("fleet-all-dead", "$1", { "@tmux_ide_adopted": "1" }, deadDir());
      const window = mock.window(session, "@1", "editor");
      mock.pane(window, "%1", { active: true, currentPath: deadDir(), currentCommand: "zsh" });
      const registry = new FakeRegistry();
      const authority = new WorkspacePromotionAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: io(mock, { canonicalProjectDir: realCanonical }),
      });

      await expect(
        authority.promote(request(fleetSessionIdForName("fleet-all-dead"))),
      ).rejects.toMatchObject({
        code: "promotion_verification_failed",
        context: { reason: "project_directory_unavailable" },
      });
      // Nothing resolved -> harmless: no registry admission.
      expect(registry.list()).toHaveLength(0);
    });
  });
});

describe("the tmux server of a promotion (#1149)", () => {
  const on = (mock: MockTmux, pid: string, startTime = "1") => ({
    identity: { pid, startTime },
    runTmux: vi.fn(io(mock).runTmux!),
  });
  const setup = () => {
    const [old, now] = [new MockTmux(), new MockTmux()];
    const { name } = adoptedAgentSession(old);
    adoptedAgentSession(now);
    const registry = new FakeRegistry();
    const servers = { old: on(old, "1"), now: on(now, "2") };
    const state: { server: ReturnType<typeof on> } = { server: servers.old };
    const authority = new WorkspacePromotionAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: { canonicalProjectDir: async (path) => path, now: () => NOW_MS },
      server: () => state.server,
    });
    const stamp = (mock: MockTmux) => mock.paneOption("%1")!.options.get("@tmux_ide_pane_id");
    return {
      old,
      now,
      registry,
      servers,
      state,
      authority,
      stamp,
      id: fleetSessionIdForName(name),
    };
  };

  it("stays the same until the operation ends, and the next one takes the current one", async () => {
    const t = setup();
    t.servers.old.runTmux.mockImplementationOnce(async (args) => {
      t.state.server = t.servers.now;
      return io(t.old).runTmux!(args);
    });
    expect(await t.authority.promote(request(t.id))).toMatchObject({ outcome: "promoted" });
    expect(t.servers.now.runTmux).not.toHaveBeenCalled();
    expect(t.stamp(t.old)).toMatch(/^pane\.promoted\./u);
    expect(t.stamp(t.now)).toBeUndefined();

    const asked = t.servers.old.runTmux.mock.calls.length;
    await t.authority.promote(request(t.id));
    expect(t.stamp(t.now)).toMatch(/^pane\.promoted\./u);
    expect(t.servers.old.runTmux).toHaveBeenCalledTimes(asked);
  });

  it.each([
    ["another process number", "2", "1"],
    ["the same number again", "1", "2"],
  ])("gets a repeated operation done on a server with %s", async (_what, pid, startTime) => {
    const t = setup();
    const repeated = request(t.id);
    await t.authority.promote(repeated);
    t.state.server = on(t.now, pid, startTime);
    await t.authority.promote(repeated);
    expect(t.stamp(t.now)).toMatch(/^pane\.promoted\./u);
  });

  it("does what failed on the server before it", async () => {
    const t = setup();
    t.servers.old.runTmux.mockRejectedValue(new Error("the server is gone"));
    const repeated = request(t.id);
    await expect(t.authority.promote(repeated)).rejects.toMatchObject({
      context: { reason: "unexpected_failure" },
    });
    t.state.server = t.servers.now;
    expect(await t.authority.promote(repeated)).toMatchObject({ outcome: "promoted" });
  });

  it("keeps its answers when only its socket file is new", async () => {
    const t = setup();
    const repeated = request(t.id);
    await t.authority.promote(repeated);
    const again = on(t.old, "1");
    t.state.server = again;
    expect(await t.authority.promote(repeated)).toMatchObject({ outcome: "replayed" });
    expect(again.runTmux).not.toHaveBeenCalled();
  });
});
