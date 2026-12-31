import type { Workspace, WorkspaceOpenMutationRequest } from "@tmux-ide/contracts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  deriveWorkspaceOpenIdentity,
  WorkspaceOpenAuthority,
  WorkspaceOpenError,
  type WorkspaceOpenIo,
} from "../workspace-open.ts";
import { TmuxReadStopped } from "../bounded-tmux-read.ts";
import { TmuxNotAnsweringError } from "../session-creation-server.ts";

const DAEMON = "20000000-0000-4000-8000-000000000002";
const OPERATION = "10000000-0000-4000-8000-000000000001";
const CANONICAL_ROOT = "/canonical/project";

function request(
  overrides: Partial<WorkspaceOpenMutationRequest> = {},
): WorkspaceOpenMutationRequest {
  return {
    operationId: OPERATION,
    expectedDaemonInstanceId: DAEMON,
    intent: { projectDir: "/selected/project" },
    ...overrides,
  };
}

class MemoryRegistry {
  readonly workspaces: Workspace[];

  constructor(seed: Workspace[] = []) {
    this.workspaces = [...seed];
  }

  list(): Workspace[] {
    return [...this.workspaces];
  }

  get(name: string): Workspace | null {
    return this.workspaces.find((workspace) => workspace.name === name) ?? null;
  }

  add(input: {
    name: string;
    sessionName?: string;
    projectDir: string;
    ideConfigPath?: string | null;
    configKind?: "workspace" | "legacy" | "none";
    configPath?: string | null;
    hasWorkspaceConfig?: boolean;
  }): Workspace {
    if (this.get(input.name)) throw new Error("duplicate");
    const workspace: Workspace = {
      name: input.name,
      sessionName: input.sessionName ?? input.name,
      projectDir: input.projectDir,
      ideConfigPath: input.ideConfigPath ?? null,
      configKind: input.configKind,
      configPath: input.configPath,
      hasWorkspaceConfig: input.hasWorkspaceConfig,
      addedAt: "2026-07-22T00:00:00.000Z",
    };
    this.workspaces.push(workspace);
    return workspace;
  }

  readonly volatile = new Set<string>();

  isVolatile(name: string): boolean {
    return this.volatile.has(name);
  }

  remove(name: string): void {
    this.volatile.delete(name);
    this.workspaces.splice(this.workspaces.indexOf(this.get(name)!), 1);
  }

  renameSession(name: string, sessionName: string): Workspace {
    const workspace = this.get(name)!;
    workspace.sessionName = sessionName;
    return workspace;
  }
}

interface FakeSession {
  name: string;
  id: string;
  paneId: string;
  windowId: string;
  environment?: string;
  options: Map<string, string>;
  paneOptions: Map<string, string>;
  windowOptions: Map<string, string>;
  title: string;
  paneCount: number;
  extraPanes: Array<{
    paneId: string;
    windowId: string;
    title: string;
    paneOptions: Map<string, string>;
    windowOptions: Map<string, string>;
  }>;
}

class FakeTmux {
  readonly calls: string[][] = [];
  /** The answer of this call (counted from here on) never comes, whether tmux does it or not. */
  silent: { after: number; done: boolean } | null = null;
  session: FakeSession | null = null;
  creations = 0;
  failOption: string | null = null;
  racedIdentity: ReturnType<typeof deriveWorkspaceOpenIdentity> | null = null;

  install(identity: ReturnType<typeof deriveWorkspaceOpenIdentity>): void {
    this.session = {
      name: identity.sessionName,
      id: "$9",
      paneId: "%9",
      windowId: "@9",
      options: new Map([
        ["@tmux_ide_workspace_open_v1", identity.projectKey],
        ["@tmux_ide_workspace_name", identity.workspaceName],
        ["@tmux_ide_workspace_open_operation", "external-operation"],
      ]),
      paneOptions: new Map([
        ["@tmux_ide_pane_id", identity.initialPaneId],
        ["@ide_type", "shell"],
        ["@ide_role", "shell"],
        ["@ide_name", "Terminal"],
      ]),
      windowOptions: new Map([["@tmux_ide_window_id", identity.initialWindowId]]),
      title: "Terminal",
      paneCount: 1,
      extraPanes: [],
    };
  }

  run = async (input: readonly string[]): Promise<string> => {
    if (this.silent && this.silent.after-- === 0) {
      const { done } = this.silent;
      if (done) await this.answer(input);
      else this.calls.push([...input]);
      this.silent = { after: 0, done: false };
      throw new TmuxReadStopped();
    }
    return this.answer(input);
  };

  private async answer(input: readonly string[]): Promise<string> {
    const args = [...input];
    this.calls.push(args);
    switch (args[0]) {
      case "list-sessions":
        if (!this.session) return "";
        return [
          this.session.name,
          this.session.id,
          this.session.options.get("@tmux_ide_workspace_open_v1") ?? "",
          this.session.options.get("@tmux_ide_workspace_name") ?? "",
          this.session.options.get("@tmux_ide_workspace_open_operation") ?? "",
        ].join("\t");
      case "new-session": {
        if (this.session) throw new Error("duplicate session");
        if (this.racedIdentity) {
          this.install(this.racedIdentity);
          throw new Error("duplicate session after compatible winner");
        }
        this.creations += 1;
        this.session = {
          name: args[args.indexOf("-s") + 1]!,
          id: `$${this.creations}`,
          paneId: `%${this.creations}`,
          windowId: `@${this.creations}`,
          environment: args[args.indexOf("-e") + 1]!,
          options: new Map(),
          paneOptions: new Map(),
          windowOptions: new Map(),
          title: "Terminal",
          paneCount: 1,
          extraPanes: [],
        };
        return `${this.session.id}\t${this.session.paneId}\t${this.session.windowId}`;
      }
      case "show-environment":
        return `TERM=screen\n${this.session?.environment ?? ""}\n`;
      case "set-environment":
        if (!this.session) throw new Error("missing target");
        return "";
      case "set-option": {
        if (!this.session) throw new Error("missing target");
        const option = args.at(-2)!;
        if (option === this.failOption) throw new Error("injected option failure");
        const value = args.at(-1)!;
        const options = args.includes("-p")
          ? this.session.paneOptions
          : args.includes("-w")
            ? this.session.windowOptions
            : this.session.options;
        options.set(option, value);
        return "";
      }
      case "select-pane":
        if (!this.session) throw new Error("missing target");
        this.session.title = args.at(-1)!;
        return "";
      case "list-panes": {
        if (!this.session) throw new Error("missing target");
        if (args.at(-1) === "#{session_id}\t#{pane_id}") {
          const lines = [`${this.session.id}\t${this.session.paneId}`];
          if (this.session.paneCount > 1) lines.push(`${this.session.id}\t%99`);
          for (const pane of this.session.extraPanes) {
            lines.push(`${this.session.id}\t${pane.paneId}`);
          }
          return lines.join("\n");
        }
        if (args.at(-1) === "#{session_id}\t#{pane_id}\t#{window_id}")
          return [
            ...this.session.extraPanes.map((pane) => [
              this.session!.id,
              pane.paneId,
              pane.windowId,
            ]),
            [this.session.id, this.session.paneId, this.session.windowId],
          ]
            .map((row) => row.join("\t"))
            .join("\n");
        const windowCount = 1 + new Set(this.session.extraPanes.map((pane) => pane.windowId)).size;
        const row = (
          paneId: string,
          windowId: string,
          title: string,
          windowPaneCount: number,
          paneOptions: Map<string, string>,
          windowOptions: Map<string, string>,
        ): string => {
          const facts: Record<string, string> = {
            session_name: this.session!.name,
            session_id: this.session!.id,
            window_id: windowId,
            window_name: title,
            window_panes: String(windowPaneCount),
            session_windows: String(windowCount),
            pane_id: paneId,
          };
          return args
            .at(-1)!
            .replace(
              /#\{([^}]+)\}/gu,
              (_match, fact: string) =>
                facts[fact] ?? paneOptions.get(fact) ?? windowOptions.get(fact) ?? "",
            );
        };
        const lines = [
          row(
            this.session.paneId,
            this.session.windowId,
            this.session.title,
            this.session.paneCount,
            this.session.paneOptions,
            this.session.windowOptions,
          ),
        ];
        if (this.session.paneCount > 1) {
          lines.push(
            row(
              "%99",
              this.session.windowId,
              this.session.title,
              this.session.paneCount,
              new Map(),
              this.session.windowOptions,
            ),
          );
        }
        for (const pane of this.session.extraPanes) {
          const paneCount = this.session.extraPanes.filter(
            (candidate) => candidate.windowId === pane.windowId,
          ).length;
          lines.push(
            row(
              pane.paneId,
              pane.windowId,
              pane.title,
              paneCount,
              pane.paneOptions,
              pane.windowOptions,
            ),
          );
        }
        return lines.join("\n");
      }
      case "kill-session":
        if (!this.session || args.at(-1) !== this.session.id) throw new Error("missing target");
        this.session = null;
        return "";
      default:
        throw new Error(`unexpected tmux command: ${String(args[0])}`);
    }
  }
}

function rig(
  options: {
    canonicalRoot?: string;
    maxOperations?: number;
    registry?: MemoryRegistry;
    tmux?: FakeTmux;
    server?: () => Promise<WorkspaceOpenIo["runTmux"]>;
    stampPanes?: (sessionName: string) => Promise<void>;
  } = {},
) {
  const canonicalRoot = options.canonicalRoot ?? CANONICAL_ROOT;
  const registry = options.registry ?? new MemoryRegistry();
  const tmux = options.tmux ?? new FakeTmux();
  const io: WorkspaceOpenIo = {
    resolveConfigFreeProjectDir: async () => canonicalRoot,
    canonicalRegisteredProjectDir: (path) => path,
    runTmux: tmux.run,
    isMissingTmuxTarget: (error) => (error as Error).message.includes("missing"),
    isTmuxUnavailable: (error) => (error as Error).message.startsWith("no server running"),
  };
  const authority = new WorkspaceOpenAuthority({
    daemonInstanceId: DAEMON,
    registry,
    io,
    maxOperations: options.maxOperations,
    server: options.server,
    stampPanes: options.stampPanes,
  });
  return { authority, registry, tmux, identity: deriveWorkspaceOpenIdentity(canonicalRoot) };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof WorkspaceOpenError ? error.code : undefined;
}

describe("WorkspaceOpenAuthority", () => {
  it("creates one stamped shell workspace, registers configKind none, and returns no runtime facts", async () => {
    const { authority, registry, tmux, identity } = rig();
    const result = await authority.open(request());

    expect(result).toEqual({
      operationId: OPERATION,
      daemonInstanceId: DAEMON,
      outcome: "created",
      resource: {
        resourceVersion: 1,
        workspaceName: identity.workspaceName,
        initialPaneId: identity.initialPaneId,
      },
    });
    expect(registry.workspaces).toEqual([
      expect.objectContaining({
        name: identity.workspaceName,
        sessionName: identity.sessionName,
        projectDir: CANONICAL_ROOT,
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
      }),
    ]);
    expect(tmux.calls.find((call) => call[0] === "new-session")).toEqual([
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{session_id}\t#{pane_id}\t#{window_id}",
      "-e",
      `TMUX_IDE_WORKSPACE_OPEN=${identity.projectKey}`,
      "-s",
      identity.sessionName,
      "-c",
      CANONICAL_ROOT,
      "-n",
      "Terminal",
      "exec env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' \"${SHELL:-/bin/sh}\" -l",
    ]);
    expect(tmux.calls).toContainEqual(["set-environment", "-r", "-t", "$1:", "NO_COLOR"]);
    expect(tmux.calls).toContainEqual(["set-environment", "-t", "$1:", "COLORTERM", "truecolor"]);
    expect(tmux.session?.options.get("@tmux_ide_workspace_open_operation")).toBe(OPERATION);
    expect(tmux.session?.paneOptions.get("@tmux_ide_pane_id")).toBe(identity.initialPaneId);
    expect(tmux.session?.windowOptions.get("@tmux_ide_window_id")).toBe(identity.initialWindowId);
    expect(JSON.stringify(result)).not.toMatch(/projectDir|sessionName|runtime|tmux|%1|\$1/u);
  });

  it("replays the same operation and idempotently reopens with another operation", async () => {
    const { authority, tmux } = rig();
    const created = await authority.open(request());
    const replayed = await authority.open(request());
    const reopened = await authority.open(
      request({ operationId: "30000000-0000-4000-8000-000000000003" }),
    );

    expect(created.outcome).toBe("created");
    expect(replayed.outcome).toBe("replayed");
    expect(reopened.outcome).toBe("reopened");
    expect(reopened.resource).toEqual(created.resource);
    expect(tmux.creations).toBe(1);
  });

  it("derives alias-stable identities and separates same-basename roots", async () => {
    const first = deriveWorkspaceOpenIdentity("/one/project");
    const alias = deriveWorkspaceOpenIdentity("/one/project");
    const collision = deriveWorkspaceOpenIdentity("/two/project");
    expect(first).toEqual({
      workspaceName: "project-2eb2e31cb1b3c4a359f73f4ebe8b94de",
      sessionName: "project-2eb2e31cb1b3c4a359f73f4ebe8b94de",
      projectKey: "2eb2e31cb1b3c4a359f73f4ebe8b94de",
      initialPaneId: "pane.workspace.2eb2e31cb1b3c4a359f73f4ebe8b94de",
      initialWindowId: "window.workspace.2eb2e31cb1b3c4a359f73f4ebe8b94de",
    });
    expect(alias).toEqual(first);
    expect(collision.workspaceName).not.toBe(first.workspaceName);
    expect(collision.initialPaneId).not.toBe(first.initialPaneId);
    expect(first.workspaceName.endsWith(first.projectKey)).toBe(true);
    expect(first.workspaceName.length).toBeLessThanOrEqual(97);
  });

  it("rejects a configured project instead of silently treating it as config-free", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-open-configured-"));
    const tmux = new FakeTmux();
    try {
      writeFileSync(
        join(root, "ide.yml"),
        "name: configured\nrows:\n  - panes:\n      - title: Shell\n",
      );
      const authority = new WorkspaceOpenAuthority({
        daemonInstanceId: DAEMON,
        registry: new MemoryRegistry(),
        io: {
          runTmux: tmux.run,
          isMissingTmuxTarget: () => false,
          isTmuxUnavailable: () => false,
        },
      });

      await expect(authority.open(request({ intent: { projectDir: root } }))).rejects.toSatisfy(
        (error: unknown) => errorCode(error) === "workspace_unavailable",
      );
      expect(tmux.creations).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an unrelated tmux session at the derived name without killing it", async () => {
    const tmux = new FakeTmux();
    const { authority, identity } = rig({ tmux });
    tmux.install(identity);
    tmux.session!.options.set("@tmux_ide_workspace_open_v1", "another-project");

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "session_conflict",
    );
    expect(tmux.session).not.toBeNull();
    expect(tmux.calls.some((call) => call[0] === "kill-session")).toBe(false);
  });

  it("adopts a fully stamped compatible winner after a create race", async () => {
    const tmux = new FakeTmux();
    const { authority, identity, registry } = rig({ tmux });
    tmux.racedIdentity = identity;

    const result = await authority.open(request());
    expect(result.outcome).toBe("reopened");
    expect(result.resource.workspaceName).toBe(identity.workspaceName);
    expect(registry.workspaces).toHaveLength(1);
    expect(tmux.session?.id).toBe("$9");
    expect(tmux.calls.some((call) => call[0] === "kill-session")).toBe(false);
  });

  it("opens the project's own session when that has another name now", async () => {
    const { authority, registry, tmux } = rig();
    await authority.open(request());
    tmux.session!.name = "later";
    // The registry knows it already, or it doesn't.
    for (const known of ["later", registry.workspaces[0]!.name]) {
      registry.workspaces[0]!.sessionName = known;
      const again = await authority.open(request({ operationId: crypto.randomUUID() }));
      expect(again.outcome).toBe("reopened");
      expect(registry.workspaces).toMatchObject([{ sessionName: "later" }]);
    }
    expect(tmux.creations).toBe(1);
  });

  it("starts the project under its own name when the renamed session ended", async () => {
    const { authority, identity, registry, tmux } = rig();
    await authority.open(request());
    registry.workspaces[0]!.sessionName = "later";
    tmux.session = null;
    const again = await authority.open(request({ operationId: crypto.randomUUID() }));
    expect(again.outcome).toBe("created");
    expect(tmux.session!.name).toBe(identity.sessionName);
    expect(registry.workspaces).toMatchObject([{ sessionName: identity.sessionName }]);
  });

  it("re-proves exact registry membership and mapping before replay", async () => {
    const deleted = rig();
    await deleted.authority.open(request());
    deleted.registry.workspaces.splice(0);
    await expect(deleted.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );

    const altered = rig();
    await altered.authority.open(request());
    altered.registry.workspaces[0]!.sessionName = "another-session";
    await expect(altered.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );
  });

  it("rejects replay when a later registry alias duplicates the canonical membership", async () => {
    const { authority, identity, registry } = rig();
    await authority.open(request());
    registry.workspaces.push({
      name: "later-alias",
      sessionName: identity.sessionName,
      projectDir: CANONICAL_ROOT,
      ideConfigPath: null,
      configKind: "none",
      configPath: null,
      hasWorkspaceConfig: false,
      addedAt: "2026-07-22T00:00:01.000Z",
    });

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );
  });

  it("rejects replay after the exact tmux session has been renamed", async () => {
    const { authority, tmux } = rig();
    await authority.open(request());
    tmux.session!.name = "renamed-outside-tmux-ide";

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );
  });

  it("opens after its first window was split, once every pane has an id", async () => {
    const tmux = new FakeTmux();
    const registry = new MemoryRegistry();
    const stamped: string[] = [];
    const { authority, identity } = rig({
      tmux,
      registry,
      stampPanes: async (sessionName) => {
        // A promotion finds the session by its registration.
        expect(registry.workspaces.map((known) => known.sessionName)).toEqual([sessionName]);
        stamped.push(sessionName);
      },
    });
    await authority.open(request());
    expect(stamped).toEqual([]);
    tmux.session!.paneCount = 2;
    registry.workspaces.splice(0);
    const again = { operationId: "30000000-0000-4000-8000-000000000003" };
    await expect(authority.open(request(again))).resolves.toMatchObject({
      outcome: "reopened",
      resource: { initialPaneId: identity.initialPaneId },
    });
    await expect(authority.open(request())).resolves.toMatchObject({ outcome: "replayed" });
    expect(stamped).toEqual([identity.sessionName, identity.sessionName]);
  });

  it("has a window without an id given one, also when each of its panes has one", async () => {
    // What `break-pane` leaves of a pane that had its id already.
    const stamped: string[] = [];
    const { authority, tmux, identity } = rig({
      stampPanes: async (sessionName) => void stamped.push(sessionName),
    });
    await authority.open(request());
    tmux.session!.extraPanes.push({
      paneId: "%88",
      windowId: "@88",
      title: "Terminal",
      paneOptions: new Map([["@tmux_ide_pane_id", "pane.30000000000040008000000000000003"]]),
      windowOptions: new Map(),
    });
    await expect(authority.open(request())).resolves.toMatchObject({ outcome: "replayed" });
    expect(stamped).toEqual([identity.sessionName]);
  });

  it("refuses when the later panes get no id, or when nothing can give them one", async () => {
    const failing = rig({ stampPanes: () => Promise.reject(new Error("changed")) });
    await failing.authority.open(request());
    failing.tmux.session!.paneCount = 2;
    await expect(failing.authority.open(request())).rejects.toMatchObject({
      code: "workspace_resource_changed",
      context: { reason: "later_panes_not_stamped" },
    });
    const none = rig();
    await none.authority.open(request());
    none.tmux.session!.paneCount = 2;
    await expect(none.authority.open(request())).rejects.toMatchObject({
      context: { reason: "live_workspace_proof_changed" },
    });
  });

  it.each([
    ["has another id", (pane: Map<string, string>) => pane.set("@tmux_ide_pane_id", "pane.other")],
    ["lost its id", (pane: Map<string, string>) => pane.delete("@tmux_ide_pane_id")],
    ["is of another type", (pane: Map<string, string>) => pane.set("@ide_type", "agent")],
    ["has another role", (pane: Map<string, string>) => pane.set("@ide_role", "agent")],
  ])("refuses, and stamps nothing, when the first pane %s", async (_what, change) => {
    const stamped: string[] = [];
    const { authority, tmux } = rig({
      stampPanes: async (sessionName) => void stamped.push(sessionName),
    });
    await authority.open(request());
    tmux.session!.paneCount = 2;
    change(tmux.session!.paneOptions);
    await expect(
      authority.open(request({ operationId: "30000000-0000-4000-8000-000000000003" })),
    ).rejects.toMatchObject({ context: { reason: "initial_pane_metadata_changed" } });
    expect(stamped).toEqual([]);
  });

  it("rejects a moved initial pane", async () => {
    const moved = rig();
    await moved.authority.open(request());
    moved.tmux.session!.windowId = "@77";
    moved.tmux.session!.windowOptions.clear();
    await expect(moved.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );
  });

  it("rejects duplicate semantic stamps and altered initial-pane metadata", async () => {
    const duplicate = rig();
    await duplicate.authority.open(request());
    duplicate.tmux.session!.extraPanes.push({
      paneId: "%88",
      windowId: "@88",
      title: "Other",
      paneOptions: new Map([
        ["@tmux_ide_pane_id", duplicate.identity.initialPaneId],
        ["@ide_type", "agent"],
        ["@ide_role", "implementer"],
        ["@ide_name", "Duplicate"],
      ]),
      windowOptions: new Map(),
    });
    await expect(duplicate.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );

    const duplicateWindow = rig();
    await duplicateWindow.authority.open(request());
    duplicateWindow.tmux.session!.extraPanes.push({
      paneId: "%89",
      windowId: "@89",
      title: "Terminal",
      paneOptions: new Map([
        ["@tmux_ide_pane_id", "pane.50000000000040008000000000000005"],
        ["@ide_type", "shell"],
        ["@ide_role", "shell"],
        ["@ide_name", "Terminal"],
      ]),
      windowOptions: new Map([["@tmux_ide_window_id", duplicateWindow.identity.initialWindowId]]),
    });
    await expect(duplicateWindow.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );

    const altered = rig();
    await altered.authority.open(request());
    altered.tmux.session!.paneOptions.set("@ide_role", "implementer");
    await expect(altered.authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_resource_changed",
    );
  });

  it("reopens after later application windows when every pane remains uniquely semantic", async () => {
    const { authority, tmux } = rig();
    await authority.open(request());
    tmux.session!.extraPanes.push({
      paneId: "%88",
      windowId: "@88",
      title: "Implementer",
      paneOptions: new Map([
        ["@tmux_ide_pane_id", "pane.30000000000040008000000000000003"],
        ["@ide_type", "agent"],
        ["@ide_role", "implementer"],
        ["@ide_name", "Implementer"],
      ]),
      windowOptions: new Map(),
    });

    await expect(
      authority.open(request({ operationId: "30000000-0000-4000-8000-000000000003" })),
    ).resolves.toMatchObject({ outcome: "reopened" });
  });

  it("reopens after its window and its pane got other names", async () => {
    const { authority, tmux } = rig();
    await authority.open(request());
    tmux.session!.title = "api server";
    tmux.session!.paneOptions.set("@ide_name", "api server");
    await expect(
      authority.open(request({ operationId: "30000000-0000-4000-8000-000000000003" })),
    ).resolves.toMatchObject({ outcome: "reopened" });
    // The answer to the first request holds too.
    await expect(authority.open(request())).resolves.toMatchObject({ outcome: "replayed" });
  });

  it.each([
    ["the window gets another name", (session: FakeSession) => (session.title = "vim"), true],
    ["the windows change places", (session: FakeSession) => session.extraPanes.reverse(), true],
    ["the pane is another one", (session: FakeSession) => (session.paneId = "%77"), false],
    ["the window is another one", (session: FakeSession) => (session.windowId = "@77"), false],
  ])("reads twice, and %s between the two", async (_what, change, opens) => {
    const tmux = new FakeTmux();
    // The opening that creates it reads twice as well: that one stays as it is.
    let reads = Number.NaN;
    const run = tmux.run;
    tmux.run = (args) => {
      const reading = args[0] === "list-panes" && args.at(-1)!.includes("@ide_role");
      if (reading && ++reads === 2) change(tmux.session!);
      return run(args);
    };
    const { authority } = rig({ tmux });
    await authority.open(request());
    for (const [index, name] of ["one", "two"].entries())
      tmux.session!.extraPanes.push({
        paneId: `%8${index}`,
        windowId: `@8${index}`,
        title: name,
        paneOptions: new Map([
          ["@tmux_ide_pane_id", `pane.3000000000004000800000000000000${index}`],
        ]),
        windowOptions: new Map(),
      });
    reads = 0;
    const reopened = authority.open(
      request({ operationId: "30000000-0000-4000-8000-000000000003" }),
    );
    if (opens) await expect(reopened).resolves.toMatchObject({ outcome: "reopened" });
    else
      await expect(reopened).rejects.toMatchObject({
        context: { reason: "tmux_pane_inventory_changed_during_proof" },
      });
    expect(reads).toBe(2);
  });

  it("refuses a canonical project already registered under another identity", async () => {
    const registry = new MemoryRegistry([
      {
        name: "legacy-name",
        sessionName: "legacy-session",
        projectDir: CANONICAL_ROOT,
        ideConfigPath: null,
        configKind: "none",
        configPath: null,
        hasWorkspaceConfig: false,
        addedAt: "2026-07-22T00:00:00.000Z",
      },
    ]);
    const { authority, tmux } = rig({ registry });

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_conflict",
    );
    expect(tmux.creations).toBe(0);
  });

  it("rolls back only the exact operation-owned session after partial setup failure", async () => {
    const tmux = new FakeTmux();
    tmux.failOption = "@tmux_ide_workspace_name";
    const { authority } = rig({ tmux });

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_creation_failed",
    );
    expect(tmux.session).toBeNull();
    expect(tmux.calls.find((call) => call[0] === "kill-session")).toEqual([
      "kill-session",
      "-t",
      "$1",
    ]);
  });

  it("preserves a session when operation ownership cannot be proven during rollback", async () => {
    const tmux = new FakeTmux();
    tmux.failOption = "@tmux_ide_workspace_open_operation";
    const { authority } = rig({ tmux });

    await expect(authority.open(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_cleanup_unproven",
    );
    expect(tmux.session).not.toBeNull();
    expect(tmux.calls.some((call) => call[0] === "kill-session")).toBe(false);
  });

  it("preserves daemon generation and operation correlation semantics", async () => {
    const { authority } = rig();
    await expect(
      authority.open(request({ expectedDaemonInstanceId: "40000000-0000-4000-8000-000000000004" })),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "daemon_instance_mismatch");

    await authority.open(request());
    await expect(
      authority.open(request({ intent: { projectDir: "/different/intent" } })),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "operation_conflict");
  });
});

describe("the tmux server of an open (#1149)", () => {
  it("is asked for once for each operation, also when it changes meanwhile", async () => {
    const [first, second, unused] = [new FakeTmux(), new FakeTmux(), new FakeTmux()];
    const servers = [first, second];
    const server = vi.fn(async () => servers.shift()!.run);
    const { authority, tmux } = rig({ tmux: unused, server });
    expect(await authority.open(request())).toMatchObject({ outcome: "created" });
    expect(
      await authority.open(request({ operationId: "30000000-0000-4000-8000-000000000003" })),
    ).toMatchObject({ outcome: "created" });
    expect(server).toHaveBeenCalledTimes(2);
    expect([first.creations, second.creations]).toEqual([1, 1]);
    expect(tmux.calls).toEqual([]);
  });

  it("isn't changed by the next operation that waits for its turn", async () => {
    const [first, second] = [new FakeTmux(), new FakeTmux()];
    const servers = [first, second];
    const { authority } = rig({ server: async () => servers.shift()!.run });
    const both = await Promise.all([
      authority.open(request()),
      authority.open(request({ operationId: "30000000-0000-4000-8000-000000000003" })),
    ]);
    expect(both.map(({ outcome }) => outcome)).toEqual(["created", "created"]);
    expect([first.creations, second.creations]).toEqual([1, 1]);
  });

  it("can be asked for again with the same operation when it didn't answer", async () => {
    const tmux = new FakeTmux();
    const server = vi.fn(async () => tmux.run).mockRejectedValueOnce(new Error("frozen"));
    const { authority } = rig({ server });
    await expect(authority.open(request())).rejects.toMatchObject({
      code: "workspace_unavailable",
      context: { operationId: OPERATION },
    });
    expect(await authority.open(request())).toMatchObject({ outcome: "created" });
  });

  it("names a tmux that doesn't answer as the reason (#1241)", async () => {
    const frozen = new TmuxNotAnsweringError(new Error("refused."));
    const { authority } = rig({ server: () => Promise.reject(frozen) });
    await expect(authority.open(request())).rejects.toMatchObject({
      code: "workspace_unavailable",
      message: frozen.message,
      context: { operationId: OPERATION, reason: "tmux_not_answering" },
    });
  });

  it("gets no session when the daemon stopped while it was looked for", async () => {
    const tmux = new FakeTmux();
    let answer!: () => void;
    const { authority } = rig({
      server: () => new Promise((resolve) => (answer = () => resolve(tmux.run))),
    });
    const opening = authority.open(request());
    await vi.waitFor(() => expect(answer).toBeDefined());
    const disposed = authority.dispose();
    answer();
    await expect(opening).rejects.toMatchObject({ context: { reason: "authority_disposed" } });
    await disposed;
    expect(tmux.calls).toEqual([]);
  });
});

// #1238
describe("a tmux that stops answering while a folder is opened", () => {
  const said = (error: unknown) => (error as WorkspaceOpenError).context.reason;

  it.each([true, false])(
    "leaves one whole session, whichever answer didn't come (done: %s)",
    async (done) => {
      const whole = rig();
      await whole.authority.open(request());
      const total = whole.tmux.calls.length;
      expect(total).toBeGreaterThan(12);
      for (let after = 0; after < total; after += 1) {
        const { authority, registry, tmux, identity } = rig();
        tmux.silent = { after, done };
        const at = `${after}: ${whole.tmux.calls[after]![0]}`;
        const refused = await authority.open(request()).catch((error: unknown) => error);
        expect(errorCode(refused), at).toBe("workspace_unavailable");
        expect(said(refused), at).toBe("tmux_not_answering");
        expect((refused as Error).message, at).toContain(
          after === 0 ? "nothing was started" : "nobody knows whether the new session was made",
        );
        expect(registry.workspaces, at).toEqual([]);
        // The catalog finds it before somebody opens the folder again.
        if (tmux.session) {
          const { sessionName } = identity;
          registry.add({ name: sessionName, sessionName, projectDir: CANONICAL_ROOT });
          registry.volatile.add(sessionName);
        }
        tmux.silent = null;
        const made = tmux.session !== null;
        // The same operation, or the next click.
        const operationId = after % 2 ? OPERATION : crypto.randomUUID();
        const result = await authority.open(request({ operationId }));
        expect(result.outcome, at).toBe(made ? "reopened" : "created");
        expect(tmux.creations, at).toBe(1);
        expect(tmux.calls.some(([command]) => command === "kill-session")).toBe(false);
        expect(tmux.session, at).toMatchObject({
          paneOptions: whole.tmux.session!.paneOptions,
          windowOptions: whole.tmux.session!.windowOptions,
          title: "Terminal",
        });
        expect(registry.workspaces, at).toMatchObject([
          { name: identity.workspaceName, configKind: "none" },
        ]);
        expect(registry.volatile.size, at).toBe(0);
      }
    },
  );

  it("finishes only a session that it made itself", async () => {
    const { authority, tmux, identity } = rig();
    tmux.install(identity);
    tmux.session!.options.clear();
    await expect(authority.open(request())).rejects.toMatchObject({ code: "session_conflict" });
    expect(tmux.calls.some(([command]) => command === "set-option")).toBe(false);
  });

  it("gives the marks to the first pane when there are more by now", async () => {
    const { authority, tmux, identity } = rig({ stampPanes: async () => undefined });
    tmux.silent = { after: 1, done: true };
    await expect(authority.open(request())).rejects.toThrow("nobody knows");
    tmux.silent = null;
    tmux.session!.extraPanes = [
      {
        paneId: "%12",
        windowId: "@12",
        title: "later",
        paneOptions: new Map(),
        windowOptions: new Map(),
      },
    ];
    await authority.open(request());
    const mark = ["@tmux_ide_pane_id", identity.initialPaneId];
    expect(tmux.calls).toContainEqual(["set-option", "-p", "-t", "%1", ...mark]);
  });

  it("doesn't take a refusal for no sessions, or a renamed session for an ended one", async () => {
    const tmux = new FakeTmux();
    const frozen = new TmuxNotAnsweringError(new Error("refused."));
    let refuses = false;
    const run: WorkspaceOpenIo["runTmux"] = async (args) => {
      if (refuses) throw new Error("no server running on /x");
      return tmux.run(args);
    };
    let asked = 0;
    const server = async () => {
      if (refuses && asked++ > 0) throw frozen;
      return run;
    };
    const { authority, registry } = rig({ tmux, server });
    await authority.open(request());
    tmux.session!.name = registry.workspaces[0]!.sessionName = "later";
    refuses = true;
    await expect(
      authority.open(request({ operationId: crypto.randomUUID() })),
    ).rejects.toMatchObject({ code: "workspace_unavailable", message: frozen.message });
    expect(registry.workspaces).toMatchObject([{ sessionName: "later" }]);
    expect(tmux.creations).toBe(1);
  });

  it("doesn't say that a finished open changed when tmux is only slow", async () => {
    const { authority, tmux } = rig();
    await authority.open(request());
    for (const after of [0, 1, 2]) {
      tmux.silent = { after, done: true };
      await expect(authority.open(request())).rejects.toMatchObject({
        code: "workspace_unavailable",
        context: { reason: "tmux_not_answering" },
      });
      tmux.silent = null;
      expect(await authority.open(request())).toMatchObject({ outcome: "replayed" });
    }
  });

  it("registers a session that the catalog found while it was made", async () => {
    const { registry, tmux, identity } = rig();
    // Somebody else's, found as well: it stays.
    registry.add({ name: "other", sessionName: "other", projectDir: "/other" });
    registry.volatile.add("other");
    const answer = tmux.run;
    tmux.run = async (args) => {
      const output = await answer(args);
      if (args[0] === "new-session") {
        const { sessionName } = identity;
        registry.add({ name: sessionName, sessionName, projectDir: CANONICAL_ROOT });
        registry.volatile.add(sessionName);
      }
      return output;
    };
    const { authority } = rig({ registry, tmux });
    expect(await authority.open(request())).toMatchObject({ outcome: "created" });
    expect(registry.workspaces).toMatchObject([
      { name: "other" },
      { name: identity.workspaceName, configKind: "none" },
    ]);
    expect([...registry.volatile]).toEqual(["other"]);
  });
});

it("reports retained-ledger pressure without retiring or probing during snapshots", async () => {
  const { authority, tmux } = rig({ maxOperations: 1 });
  await authority.open(request());
  const calls = tmux.calls.length;
  for (let index = 0; index < 10; index++)
    expect(authority.admissionSnapshot()).toMatchObject({
      pending: 0,
      retained: 1,
      retentionLimit: 1,
      retentionMayBlock: true,
    });
  expect(tmux.calls).toHaveLength(calls);
  expect(await authority.open(request())).toBeDefined();
  await authority.dispose();
  expect(authority.admissionSnapshot()).toMatchObject({ disposed: true, retained: 0 });
});
