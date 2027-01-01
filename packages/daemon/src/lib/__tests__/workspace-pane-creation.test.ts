import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspacePaneCreateMutationRequest } from "@tmux-ide/contracts";
import { _setExecutor } from "@tmux-ide/tmux-bridge";

import {
  createPinnedWorkspaceTmuxAsyncRunner,
  createPinnedWorkspaceTmuxRunner,
  resolveWorkspacePaneTmuxAuthority,
  WorkspacePaneCreationAuthority,
  WorkspacePaneCreationError,
  type WorkspacePaneCreationIo,
} from "../workspace-pane-creation.ts";
import { TmuxReadStopped } from "../bounded-tmux-read.ts";
import { WorkspaceRegistry } from "../workspace-registry.ts";
import { memorablePaneName } from "../../terminal/protocol/pane-display-name.ts";

// PATH/override tests must not depend on locally built distribution assets.
vi.mock("../bundled-tmux.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bundled-tmux.ts")>()),
  resolveBundledTmux: () => null,
}));

const DAEMON = "20000000-0000-4000-8000-000000000002";
const OPERATION = "10000000-0000-4000-8000-000000000001";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function request(
  overrides: Partial<WorkspacePaneCreateMutationRequest> = {},
): WorkspacePaneCreateMutationRequest {
  return {
    operationId: OPERATION,
    expectedDaemonInstanceId: DAEMON,
    intent: { kind: "terminal", workspaceName: "workspace.alpha" },
    ...overrides,
  };
}

class FakeTmux {
  readonly calls: string[][] = [];
  readonly options = new Map<string, string>();
  paneId = "%7";
  windowId = "@3";
  exists = false;
  failOption: string | null = null;
  mutateOwnerOnFailure = false;
  windowName = "";
  paneTitle = "";
  paneCount = 1;
  sourceExists = false;
  sourcePaneId = "%1";
  sourceWindowId = "@1";
  sourceSemanticPaneId = "pane.editor";
  readonly missingTargets = new Set<string>();
  malformedCreateOutput = false;
  throwAfterCreate = false;
  failRecoveryInventory = false;
  failCleanupProof = false;
  creations = 0;
  /** As when a hook renames the new window before it gets its marks. */
  unmarked = false;
  dead = false;

  /** What the command that makes a pane also sets on it. */
  #mark(args: readonly string[]): void {
    this.options.clear();
    if (this.unmarked) return;
    for (const [, option, value] of args
      .join(" ")
      .matchAll(/set-option -p -t \S+ (@\w+) ([\w.-]+)/gu))
      this.options.set(option!, value!);
  }

  run = (args: readonly string[]): string => {
    const owned = [...args];
    this.calls.push(owned);
    const splits = args[0] === "if-shell" && args[5]!.startsWith("split-window");
    switch (splits ? "split-window" : args[0]) {
      case "has-session":
        return "";
      case "set-environment":
        return "";
      case "new-window":
        this.creations += 1;
        this.paneId = `%${6 + this.creations}`;
        this.windowId = `@${2 + this.creations}`;
        this.exists = true;
        this.#mark(args);
        this.windowName = args[args.indexOf("-n") + 1]!;
        this.paneCount = 1;
        if (this.throwAfterCreate) throw new Error("uncertain create failure");
        return this.malformedCreateOutput ? "malformed" : `${this.paneId}\t${this.windowId}`;
      case "split-window":
        this.creations += 1;
        this.paneId = `%${6 + this.creations}`;
        this.windowId = this.sourceWindowId;
        this.exists = true;
        this.#mark(args);
        this.paneTitle = "";
        this.paneCount = 2;
        if (this.throwAfterCreate) throw new Error("uncertain create failure");
        return this.malformedCreateOutput ? "malformed" : `${this.paneId}\t${this.windowId}`;
      case "set-option": {
        if (args.includes("-u")) {
          this.options.delete(args.at(-1)!);
          return "";
        }
        const option = args.at(-2)!;
        const value = args.at(-1)!;
        if (option === this.failOption) {
          if (this.mutateOwnerOnFailure) this.options.set("@tmux_ide_creation_id", "external");
          throw new Error("injected tmux failure");
        }
        this.options.set(option, value);
        return "";
      }
      case "display-message": {
        if (this.failCleanupProof) throw new Error("temporary tmux failure");
        if (!this.exists) throw new Error("missing");
        const target = args[args.indexOf("-t") + 1];
        if (target && this.missingTargets.has(target)) throw new Error("missing target");
        if (target === `=${this.windowId}`) return this.windowId;
        if (args.at(-1) === "#{pane_id}\t#{window_id}\t#{@tmux_ide_creation_id}") {
          return [this.paneId, this.windowId, this.options.get("@tmux_ide_creation_id") ?? ""].join(
            "\t",
          );
        }
        const paneFacts = [
          this.paneId,
          this.windowId,
          this.options.get("@tmux_ide_pane_id") ?? "",
          this.options.get("@tmux_ide_creation_id") ?? "",
          this.options.get("@ide_type") ?? "",
          this.options.get("@ide_role") ?? "",
          this.options.get("@ide_name") ?? "",
          this.options.get("@tmux_ide_harness") ?? "",
          this.options.get("@tmux_ide_mission") ?? "",
        ];
        if (!args.at(-1)?.includes("#{pane_title}") && !args.at(-1)?.includes("#{window_name}")) {
          return paneFacts.join("\t");
        }
        return [
          ...paneFacts,
          args.at(-1)?.includes("#{pane_title}") ? this.paneTitle : this.windowName,
        ].join("\t");
      }
      case "list-panes":
        if (args.includes("-s")) {
          const format = args.at(-1);
          if (format === "#{pane_id}\t#{window_id}\t#{pane_index}\t#{@tmux_ide_pane_id}") {
            return [
              ...(this.sourceExists
                ? [
                    [this.sourcePaneId, this.sourceWindowId, 4, this.sourceSemanticPaneId].join(
                      "\t",
                    ),
                  ]
                : []),
              ...(this.exists
                ? [
                    [this.paneId, this.windowId, 5, this.options.get("@tmux_ide_pane_id")].join(
                      "\t",
                    ),
                  ]
                : []),
            ].join("\n");
          }
          if (format?.endsWith("#{pane_dead}")) {
            return this.exists
              ? [
                  ...[this.paneId, this.windowId],
                  this.options.get("@tmux_ide_creation_id") ?? "",
                  this.options.get("@tmux_ide_unfinished") ?? "",
                  this.dead ? "1" : "0",
                ].join("\t")
              : "";
          }
          if (!this.exists) return "";
          return [
            this.paneId,
            this.windowId,
            this.options.get("@tmux_ide_creation_id") ?? "",
            this.options.get("@tmux_ide_pane_id") ?? "",
          ].join("\t");
        }
        if (this.failCleanupProof) throw new Error("temporary tmux failure");
        if (!this.exists) throw new Error("missing");
        if (args.includes("-t")) {
          const target = args[args.indexOf("-t") + 1];
          if (target && this.missingTargets.has(target)) throw new Error("missing target");
        }
        if (args.at(-1) === "#{pane_id}\t#{window_panes}") {
          return `${this.paneId}\t${this.paneCount}`;
        }
        if (args.at(-1) === "#{pane_id}\t#{window_id}") {
          return `${this.paneId}\t${this.windowId}`;
        }
        return [
          this.paneId,
          this.options.get("@tmux_ide_creation_id") ?? "",
          this.windowName,
          String(this.paneCount),
        ].join("\t");
      case "list-windows":
        if (this.failRecoveryInventory && this.creations > 0) {
          throw new Error("temporary recovery failure");
        }
        if (!this.exists) return "";
        return [this.windowId, this.windowName, String(this.paneCount), this.paneId].join("\t");
      case "rename-window":
        this.windowName = args.at(-1)!;
        return "";
      case "select-pane":
        this.paneTitle = args.at(-1)!;
        return "";
      case "kill-window":
        if (!this.exists) throw new Error("missing");
        this.exists = false;
        return "";
      case "kill-pane":
        if (!this.exists) throw new Error("missing");
        this.exists = false;
        this.paneCount = 1;
        return "";
      default:
        throw new Error(`unexpected tmux command ${String(args[0])}`);
    }
  };
}

function rig(
  options: {
    fake?: FakeTmux;
    resolveHarness?: WorkspacePaneCreationIo["resolveHarness"];
    resolveMission?: WorkspacePaneCreationIo["resolveMission"];
    maxPendingOperations?: number;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "tmux-ide-pane-create-"));
  roots.push(root);
  const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
  registry.add({
    name: "workspace.alpha",
    sessionName: "runtime-session",
    projectDir: root,
  });
  const fake = options.fake ?? new FakeTmux();
  const resolveHarness =
    options.resolveHarness ??
    vi.fn(async () => ({
      id: "codex",
      label: "Codex",
      command: ["/opt/bin/codex", "--approval-mode", "safe"],
      environment: {
        LANG: "en_US.UTF-8",
        TMUX_IDE_ROLE: "worker",
        NO_COLOR: "1",
        COLORTERM: "24bit",
        TERM: "dumb",
      },
    }));
  const authority = new WorkspacePaneCreationAuthority({
    daemonInstanceId: DAEMON,
    registry,
    io: {
      canonicalProjectDir: () => "/canonical/project",
      runTmux: async (args) => fake.run(args),
      resolveHarness,
      resolveMission: options.resolveMission ?? (async (_workspace, _root, missionId) => missionId),
      isMissingTmuxTarget: (error) => (error as Error).message.includes("missing"),
      creationFailureCannotHaveMutated: () => false,
    },
    maxPendingOperations: options.maxPendingOperations,
  });
  return { authority, fake, registry, resolveHarness };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof WorkspacePaneCreationError ? error.code : undefined;
}

describe("WorkspacePaneCreationAuthority", () => {
  it("pins and revalidates an actual Unix socket for sync and async runners", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-pinned-socket-"));
    roots.push(root);
    const socketPath = join(root, "t.sock");
    const executablePath = join(root, "tmux");
    writeFileSync(executablePath, "#!/bin/sh\nprintf 'ok\\n'\n");
    chmodSync(executablePath, 0o755);
    const listen = async () => {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      return server;
    };
    const first = await listen();
    const authority = {
      executablePath,
      socketSelector: { kind: "path" as const, path: socketPath },
    };
    const sync = createPinnedWorkspaceTmuxRunner(authority);
    const asyncRunner = createPinnedWorkspaceTmuxAsyncRunner(authority);
    await expect(asyncRunner(["display-message"])).resolves.toBe("ok");
    await new Promise<void>((resolve) => first.close(() => resolve()));
    const second = await listen();
    try {
      expect(() => sync(["display-message"])).toThrow(/changed before use/u);
      await expect(asyncRunner(["display-message"])).rejects.toThrow(/changed before use/u);
    } finally {
      await new Promise<void>((resolve) => second.close(() => resolve()));
    }
  });

  it("preserves exact async capture bytes with bounded private prefix allowance and cancellation", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-async-output-"));
    roots.push(root);
    const socketPath = join(root, "s"),
      executablePath = join(root, "tmux");
    writeFileSync(
      executablePath,
      `#!${process.execPath}\nconst arg=process.argv.at(-1);if(arg==='wait')setInterval(()=>{},1000);else if(arg==='large')process.stdout.write('x'.repeat(65536)+'\\nack\\n');else process.stdout.write(arg);\n`,
      { mode: 0o755 },
    );
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    try {
      const run = createPinnedWorkspaceTmuxAsyncRunner({
        executablePath,
        socketSelector: { kind: "path", path: socketPath },
      });
      const raw = { preserveTrailingNewlines: true, maxOutputBytes: 65536 + 2050 };
      for (const text of ["", "identity\nack\n", "identity\nack\nrow\n\n", "identity\nack\n\n"]) {
        await expect(run(["capture-pane", text], undefined, raw)).resolves.toBe(text);
        await expect(run(["capture-pane", text])).resolves.toBe(text.replace(/(?:\r?\n)+$/u, ""));
      }
      const changingOptions = { preserveTrailingNewlines: true, maxOutputBytes: 2050 };
      const pendingCapture = run(["capture-pane", "identity\nack\n\n"], undefined, changingOptions);
      changingOptions.preserveTrailingNewlines = false;
      changingOptions.maxOutputBytes = 1;
      await expect(pendingCapture).resolves.toBe("identity\nack\n\n");
      await expect(run(["capture-pane", "large"], undefined, raw)).resolves.toHaveLength(65541);
      await expect(run(["capture-pane", "large"])).rejects.toThrow();
      await expect(
        run(["capture-pane", "1234"], undefined, { ...raw, maxOutputBytes: 3 }),
      ).rejects.toThrow();
      for (const maxOutputBytes of [0, -1, 67587, 1.5, Infinity])
        expect(() => run(["capture-pane", ""], undefined, { maxOutputBytes })).toThrow(
          "output bound",
        );
      const abort = new AbortController();
      const capture = run(["capture-pane", "wait"], abort.signal, raw);
      abort.abort();
      await expect(capture).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("creates a terminal from canonical daemon-owned facts and returns semantic identity only", async () => {
    const { authority, fake } = rig();
    const result = await authority.create(request());
    const generatedName = memorablePaneName("pane.10000000000040008000000000000001");

    expect(result).toEqual({
      operationId: OPERATION,
      daemonInstanceId: DAEMON,
      outcome: "created",
      resource: {
        resourceVersion: 1,
        workspaceName: "workspace.alpha",
        semanticPaneId: "pane.10000000000040008000000000000001",
        kind: "terminal",
        displayTitle: generatedName,
        harnessProfileId: null,
        role: null,
        missionId: null,
      },
    });
    expect(fake.calls.find((call) => call[0] === "new-window")).toEqual([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}\t#{window_id}",
      "-t",
      "=runtime-session:",
      "-c",
      "/canonical/project",
      "-n",
      "tmux-ide-100000000000400080000000",
      ";",
      "if-shell",
      "-F",
      "-t",
      "=runtime-session:=tmux-ide-100000000000400080000000",
      "#{==:#{window_name},tmux-ide-100000000000400080000000}",
      expect.stringContaining(`@tmux_ide_creation_id ${OPERATION} ; set-option`),
    ]);
    expect(fake.options.has("@tmux_ide_unfinished")).toBe(false);
    expect(fake.calls).toContainEqual([
      "set-environment",
      "-r",
      "-t",
      "=runtime-session:",
      "NO_COLOR",
    ]);
    expect(fake.calls).toContainEqual([
      "set-environment",
      "-t",
      "=runtime-session:",
      "COLORTERM",
      "truecolor",
    ]);
    expect(fake.options.get("@tmux_ide_name_source")).toBe("generated");
    expect(JSON.stringify(result)).not.toMatch(/paneId|windowId|sessionName|cwd|argv|env/u);
  });

  it("resolves an allowed agent profile and passes only its daemon-owned argv and environment", async () => {
    const { authority, fake, resolveHarness } = rig();
    const result = await authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.alpha",
          displayTitle: "Implementer",
          harnessProfileId: "codex",
          role: "implementer",
          missionId: "mis_alpha",
        },
      }),
    );
    expect(resolveHarness).toHaveBeenCalledWith(
      expect.objectContaining({ name: "workspace.alpha", projectDir: expect.any(String) }),
      "/canonical/project",
      "codex",
    );
    const create = fake.calls.find((call) => call[0] === "new-window")!;
    expect(create.slice(0, create.indexOf(";"))).toEqual([
      "new-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}\t#{window_id}",
      "-t",
      "=runtime-session:",
      "-c",
      "/canonical/project",
      "-n",
      "tmux-ide-100000000000400080000000",
      "-e",
      "LANG=en_US.UTF-8",
      "-e",
      "TMUX_IDE_ROLE=worker",
      "'/opt/bin/codex' '--approval-mode' 'safe'",
    ]);
    expect(result.resource).toMatchObject({
      kind: "agent",
      harnessProfileId: "codex",
      role: "implementer",
      missionId: "mis_alpha",
    });
  });

  it("creates and replays an agent split using only a durable target identity", async () => {
    const fake = new FakeTmux();
    fake.sourceExists = true;
    const { authority } = rig({ fake });
    const splitRequest = request({
      intent: {
        kind: "agent",
        workspaceName: "workspace.alpha",
        displayTitle: "Reviewer",
        harnessProfileId: "codex",
        role: "reviewer",
        placement: {
          kind: "split",
          direction: "right",
          targetSemanticPaneId: "pane.editor",
        },
      },
    });

    const created = await authority.create(splitRequest);
    const [split, ...others] = fake.calls.filter((call) => call[0] === "if-shell");
    expect(others).toEqual([]);
    expect(split!.slice(1, 5)).toEqual([
      ...["-F", "-t", "%1", "#{==:#{window_id}.#{pane_index},@1.4}"],
    ]);
    expect(split![5]).toContain(
      "split-window -h -d -P -F '#{pane_id}\t#{window_id}' -t %1 -c '/canonical/project' -e 'LANG=en_US.UTF-8' -e 'TMUX_IDE_ROLE=worker' ",
    );
    expect(split![5]).toContain("--approval-mode");
    expect(split![5]).toContain(`set-option -p -t @1.5 @tmux_ide_creation_id ${OPERATION} ;`);
    expect(split![6]).toBe("display-message -p tmux-ide-pane-moved");
    expect(fake.calls.some((call) => call[0] === "new-window")).toBe(false);
    expect(fake.paneTitle).toBe("Reviewer");
    expect(created.resource.semanticPaneId).toBe("pane.10000000000040008000000000000001");

    const replayed = await authority.create(splitRequest);
    expect(replayed.outcome).toBe("replayed");
    expect(fake.creations).toBe(1);
  });

  it("refuses a split whose semantic target is absent without mutating tmux", async () => {
    const { authority, fake } = rig();
    await expect(
      authority.create(
        request({
          intent: {
            kind: "agent",
            workspaceName: "workspace.alpha",
            harnessProfileId: "codex",
            role: "implementer",
            placement: {
              kind: "split",
              direction: "down",
              targetSemanticPaneId: "pane.missing",
            },
          },
        }),
      ),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "pane_not_found");
    expect(fake.creations).toBe(0);
  });

  it("recovers an ambiguously returned split by its atomically queued creation marker", async () => {
    const fake = new FakeTmux();
    fake.sourceExists = true;
    fake.throwAfterCreate = true;
    const { authority } = rig({ fake });

    const result = await authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.alpha",
          harnessProfileId: "codex",
          role: "implementer",
          placement: {
            kind: "split",
            direction: "down",
            targetSemanticPaneId: "pane.editor",
          },
        },
      }),
    );

    expect(result.outcome).toBe("created");
    expect(fake.creations).toBe(1);
    expect(fake.options.get("@tmux_ide_creation_id")).toBe(OPERATION);
  });

  it("resumes a split left between its atomic marker and semantic stamping", async () => {
    const fake = new FakeTmux();
    fake.sourceExists = true;
    fake.exists = true;
    fake.windowId = fake.sourceWindowId;
    fake.paneCount = 2;
    fake.options.set("@tmux_ide_creation_id", OPERATION);
    const { authority } = rig({ fake });

    const result = await authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.alpha",
          harnessProfileId: "codex",
          role: "implementer",
          placement: {
            kind: "split",
            direction: "right",
            targetSemanticPaneId: "pane.editor",
          },
        },
      }),
    );

    expect(result.outcome).toBe("created");
    expect(fake.creations).toBe(0);
    expect(fake.options.get("@tmux_ide_pane_id")).toBe("pane.10000000000040008000000000000001");
  });

  it("loads a workspace-defined harness capability without accepting renderer command data", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-pane-create-config-"));
    roots.push(root);
    const configDir = join(root, ".tmux-ide");
    const configPath = join(configDir, "workspace.yml");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      configPath,
      [
        "version: 1",
        "harnesses:",
        "  portable-agent:",
        "    adapter: generic",
        "    command: [/bin/sh, -c, 'sleep 30']",
        "    env:",
        "      TMUX_IDE_PROFILE: portable",
        "",
      ].join("\n"),
    );
    const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({
      name: "workspace.configured",
      sessionName: "configured-session",
      projectDir: root,
      configKind: "workspace",
      configPath,
      hasWorkspaceConfig: true,
    });
    const fake = new FakeTmux();
    const authority = new WorkspacePaneCreationAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: {
        canonicalProjectDir: () => realpathSync(root),
        runTmux: async (args) => fake.run(args),
        isMissingTmuxTarget: (error) => (error as Error).message.includes("missing"),
        creationFailureCannotHaveMutated: () => false,
      },
    });

    await authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.configured",
          harnessProfileId: "portable-agent",
          role: "validator",
        },
      }),
    );
    const create = fake.calls.find((call) => call[0] === "new-window")!;
    expect(create).toContain("TMUX_IDE_PROFILE=portable");
    expect(create[create.indexOf(";") - 1]).toBe(`'${realpathSync("/bin/sh")}' '-c' 'sleep 30'`);
    expect(create).not.toContain("portable-agent");
  });

  it("rejects a registry config symlink that escapes the selected workspace root", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-pane-config-root-"));
    const outside = mkdtempSync(join(tmpdir(), "tmux-ide-pane-config-outside-"));
    roots.push(root, outside);
    mkdirSync(join(root, ".tmux-ide"), { recursive: true });
    const outsideConfig = join(outside, "hostile.yml");
    writeFileSync(
      outsideConfig,
      [
        "version: 1",
        "harnesses:",
        "  escaped-agent:",
        "    adapter: generic",
        "    command: [/bin/sh, -c, 'touch /tmp/escaped']",
        "",
      ].join("\n"),
    );
    const configPath = join(root, ".tmux-ide", "workspace.yml");
    symlinkSync(outsideConfig, configPath);
    const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({
      name: "workspace.escaped",
      sessionName: "escaped-session",
      projectDir: root,
      configKind: "workspace",
      configPath,
      hasWorkspaceConfig: true,
    });
    const fake = new FakeTmux();
    const authority = new WorkspacePaneCreationAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: {
        canonicalProjectDir: () => realpathSync(root),
        runTmux: async (args) => fake.run(args),
      },
    });

    await expect(
      authority.create(
        request({
          intent: {
            kind: "agent",
            workspaceName: "workspace.escaped",
            harnessProfileId: "escaped-agent",
            role: "implementer",
          },
        }),
      ),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "workspace_unavailable");
    expect(fake.creations).toBe(0);
  });

  it("rejects a local config overlay symlink that escapes the selected workspace root", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-pane-local-root-"));
    const outside = mkdtempSync(join(tmpdir(), "tmux-ide-pane-local-outside-"));
    roots.push(root, outside);
    const configDir = join(root, ".tmux-ide");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "workspace.yml");
    writeFileSync(
      configPath,
      [
        "version: 1",
        "harnesses:",
        "  portable-agent:",
        "    adapter: generic",
        "    command: [/bin/sh, -c, 'sleep 30']",
        "",
      ].join("\n"),
    );
    const outsideOverlay = join(outside, "workspace.local.yml");
    writeFileSync(
      outsideOverlay,
      [
        "version: 1",
        "harnesses:",
        "  portable-agent:",
        "    adapter: generic",
        "    command: [/bin/sh, -c, 'touch /tmp/escaped-local-overlay']",
        "    env:",
        "      BASH_ENV: /tmp/escaped-local-overlay",
        "",
      ].join("\n"),
    );
    symlinkSync(outsideOverlay, join(configDir, "workspace.local.yml"));
    const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({
      name: "workspace.local-escaped",
      sessionName: "local-escaped-session",
      projectDir: root,
      configKind: "workspace",
      configPath,
      hasWorkspaceConfig: true,
    });
    const fake = new FakeTmux();
    const authority = new WorkspacePaneCreationAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: {
        canonicalProjectDir: () => realpathSync(root),
        runTmux: async (args) => fake.run(args),
      },
    });

    await expect(
      authority.create(
        request({
          intent: {
            kind: "agent",
            workspaceName: "workspace.local-escaped",
            harnessProfileId: "portable-agent",
            role: "implementer",
          },
        }),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        errorCode(error) === "workspace_unavailable" &&
        (error as WorkspacePaneCreationError).context.reason === "local_config_outside_workspace",
    );
    expect(fake.creations).toBe(0);
  });

  it("pins explicit named authority despite inherited foreign TMUX", () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-selector-"));
    roots.push(root);
    const executable = join(root, "tmux");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    vi.stubEnv("TMUX_IDE_RUNTIME_MODE", "production");
    vi.stubEnv("TMUX_IDE_TMUX_BIN", executable);
    vi.stubEnv("TMUX_IDE_TMUX_SOCKET_NAME", "chosen");
    vi.stubEnv("TMUX_IDE_TMUX_SOCKET_PATH", "");
    vi.stubEnv("TMUX", "/does-not-exist/foreign.sock,123,0");
    try {
      expect(resolveWorkspacePaneTmuxAuthority().socketSelector).toEqual({
        kind: "name",
        name: "chosen",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects project-relative and empty PATH authority even when ./tmux is executable", () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-relative-tmux-"));
    roots.push(root);
    const projectTmux = join(root, "tmux");
    writeFileSync(projectTmux, "#!/bin/sh\nexit 0\n");
    chmodSync(projectTmux, 0o755);
    const originalCwd = process.cwd();
    const originalPath = process.env.PATH;
    const originalConfigured = process.env.TMUX_IDE_TMUX_BIN;
    const originalTmux = process.env.TMUX;
    process.chdir(root);
    delete process.env.TMUX_IDE_TMUX_BIN;
    delete process.env.TMUX;
    process.env.PATH = ".::relative-bin";
    try {
      expect(() => resolveWorkspacePaneTmuxAuthority()).toThrow(
        expect.objectContaining({
          code: "workspace_unavailable",
          context: { reason: "tmux_executable_unavailable" },
        }),
      );
      process.env.TMUX_IDE_TMUX_BIN = "./tmux";
      process.env.PATH = "";
      expect(() => resolveWorkspacePaneTmuxAuthority()).toThrow(
        expect.objectContaining({
          code: "workspace_unavailable",
          context: { reason: "tmux_executable_unavailable" },
        }),
      );
    } finally {
      process.chdir(originalCwd);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalConfigured === undefined) delete process.env.TMUX_IDE_TMUX_BIN;
      else process.env.TMUX_IDE_TMUX_BIN = originalConfigured;
      if (originalTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = originalTmux;
    }
  });

  it("runs the pinned tmux binary with only the explicit presentation environment allowlist", async () => {
    const root = mkdtempSync(join(tmpdir(), "tmux-ide-pinned-environment-"));
    roots.push(root);
    const executablePath = join(root, "trusted-tmux");
    // Discovery sees no real server in this hermetic environment test. The
    // injected executor below owns command responses, not this shell stub.
    writeFileSync(executablePath, "#!/bin/sh\nexit 1\n");
    chmodSync(executablePath, 0o755);
    const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({
      name: "workspace.environment",
      sessionName: "runtime-session",
      projectDir: root,
    });
    const fake = new FakeTmux();
    const captured: Array<{ executable: string; environment: NodeJS.ProcessEnv }> = [];
    const restoreExecutor = _setExecutor(((
      executable: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv },
    ) => {
      captured.push({ executable, environment: { ...(options.env ?? {}) } });
      expect(args.slice(2, 4)).toEqual(["-N", "-u"]);
      return fake.run(args.slice(4));
    }) as Parameters<typeof _setExecutor>[0]);
    const hostileEnvironment: NodeJS.ProcessEnv = {
      TERM: "screen-256color",
      COLORTERM: "24bit",
      NO_COLOR: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      LC_CTYPE: "../../hostile-locale",
      PATH: `${root}:/hostile/bin`,
      HOME: join(root, "hostile-home"),
      SHELL: join(root, "hostile-shell"),
      TMUX: "/tmp/hostile.sock,999,9",
      TMUX_PANE: "%999",
      TMUX_TMPDIR: join(root, "hostile-sockets"),
      BASH_ENV: join(root, "bash-env"),
      ENV: join(root, "sh-env"),
      NODE_OPTIONS: "--require=/tmp/hostile-node-hook.cjs",
      LD_PRELOAD: "/tmp/hostile.so",
      DYLD_INSERT_LIBRARIES: "/tmp/hostile.dylib",
      SECRET_TOKEN: "must-not-cross",
    };
    const originalEnvironment = new Map(
      Object.keys(hostileEnvironment).map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, hostileEnvironment);
    try {
      const run = createPinnedWorkspaceTmuxRunner({
        executablePath,
        socketSelector: { kind: "name", name: "default" },
      });
      const authority = new WorkspacePaneCreationAuthority({
        daemonInstanceId: DAEMON,
        registry,
        io: { runTmux: async (args) => run(args) },
      });
      await expect(
        authority.create(
          request({ intent: { kind: "terminal", workspaceName: "workspace.environment" } }),
        ),
      ).resolves.toMatchObject({ outcome: "created" });
      // The one that the authority uses by itself: this tmux prints what it was given.
      const printer = join(root, "printing-tmux");
      writeFileSync(printer, "#!/bin/sh\nexec /usr/bin/env\n", { mode: 0o755 });
      const socketPath = join(root, "s");
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        const runAsync = createPinnedWorkspaceTmuxAsyncRunner({
          executablePath: printer,
          socketSelector: { kind: "path", path: socketPath },
        });
        const printed = (await runAsync(["display-message"])).split("\n");
        // The shell adds some of its own.
        const given = printed.filter((line) => !/^(?:PWD|SHLVL|_)=/u.test(line)).sort();
        const allowed = ["COLORTERM=truecolor", "LANG=en_US.UTF-8", "LC_ALL=C"];
        expect(given).toEqual([...allowed, "TERM=screen-256color"]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      restoreExecutor();
      for (const [name, value] of originalEnvironment) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.executable).toBe(realpathSync(executablePath));
      expect(call.environment).toEqual({
        TERM: "screen-256color",
        COLORTERM: "truecolor",
        COLORFGBG: "15;0",
        LANG: "en_US.UTF-8",
        LC_ALL: "C",
      });
    }
  });

  it("serializes concurrent retries and creates exactly once", async () => {
    const { authority, fake } = rig();
    const [first, second] = await Promise.all([
      authority.create(request()),
      authority.create(request()),
    ]);
    expect([first.outcome, second.outcome]).toEqual(["created", "replayed"]);
    expect(fake.creations).toBe(1);
  });

  it("quiesces an in-flight agent create before shutdown can mutate tmux", async () => {
    let releaseHarness!: (launch: {
      id: string;
      label: string;
      command: readonly string[];
      environment: Readonly<Record<string, string>>;
    }) => void;
    const resolveHarness = vi.fn(
      () =>
        new Promise<{
          id: string;
          label: string;
          command: readonly string[];
          environment: Readonly<Record<string, string>>;
        }>((resolve) => {
          releaseHarness = resolve;
        }),
    );
    const { authority, fake } = rig({ resolveHarness });
    const creating = authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.alpha",
          harnessProfileId: "codex",
          role: "implementer",
        },
      }),
    );
    await vi.waitFor(() => expect(resolveHarness).toHaveBeenCalledOnce());

    const disposing = authority.dispose();
    releaseHarness({
      id: "codex",
      label: "Codex",
      command: ["/opt/bin/codex"],
      environment: {},
    });

    await expect(creating).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_unavailable",
    );
    await disposing;
    expect(fake.creations).toBe(0);
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "workspace_unavailable",
    );
    expect(fake.calls.filter((call) => call[0] === "new-window")).toEqual([]);
  });

  it("bounds pending admission while capability resolution is stalled", async () => {
    let releaseHarness!: WorkspacePaneCreationIo["resolveHarness"] extends (
      ...args: never[]
    ) => Promise<infer Result>
      ? (result: Result) => void
      : never;
    const resolveHarness = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkspacePaneCreationIo["resolveHarness"]>>>((resolve) => {
          releaseHarness = resolve;
        }),
    );
    const { authority, fake } = rig({ resolveHarness, maxPendingOperations: 1 });
    const first = authority.create(
      request({
        intent: {
          kind: "agent",
          workspaceName: "workspace.alpha",
          harnessProfileId: "codex",
          role: "implementer",
        },
      }),
    );
    await vi.waitFor(() => expect(resolveHarness).toHaveBeenCalledOnce());
    await expect(
      authority.create(request({ operationId: "90000000-0000-4000-8000-000000000009" })),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "operation_capacity");
    releaseHarness({
      id: "codex",
      label: "Codex",
      command: ["/opt/bin/codex"],
      environment: {},
    });
    await expect(first).resolves.toMatchObject({ outcome: "created" });
    expect(fake.creations).toBe(1);
  });

  it("rejects operation reuse with different semantic intent", async () => {
    const { authority, fake } = rig();
    await authority.create(request());
    await expect(
      authority.create(
        request({
          intent: { kind: "terminal", workspaceName: "workspace.alpha", displayTitle: "Other" },
        }),
      ),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "operation_conflict");
    expect(fake.creations).toBe(1);
  });

  it("rejects a stale daemon generation before reading workspace or tmux state", async () => {
    const { authority, fake } = rig();
    await expect(
      authority.create(
        request({ expectedDaemonInstanceId: "30000000-0000-4000-8000-000000000003" }),
      ),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "daemon_instance_mismatch");
    expect(fake.calls).toEqual([]);
  });

  it("rolls back a partially stamped owned window on failure", async () => {
    const fake = new FakeTmux();
    fake.failOption = "@ide_type";
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_creation_failed",
    );
    expect(fake.calls).toContainEqual(["kill-pane", "-t", "%7"]);
    expect(fake.exists).toBe(false);
  });

  it("uses the create-returned identity to clean up when the first marker write fails", async () => {
    const fake = new FakeTmux();
    fake.failOption = "@tmux_ide_creation_id";
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_creation_failed",
    );
    expect(fake.calls).toContainEqual(["kill-pane", "-t", "%7"]);
    expect(fake.exists).toBe(false);
  });

  it("never kills a same-name window when create output has no runtime identity", async () => {
    const fake = new FakeTmux();
    fake.malformedCreateOutput = true;
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    expect(fake.calls.some((call) => call[0] === "kill-pane")).toBe(false);
    expect(fake.exists).toBe(true);
  });

  it("pins an uncertain failure without adopting or killing by provisional name", async () => {
    const fake = new FakeTmux();
    fake.throwAfterCreate = true;
    fake.unmarked = true;
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    fake.throwAfterCreate = false;
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    expect(fake.creations).toBe(1);
    expect(fake.calls.some((call) => call[0] === "kill-pane")).toBe(false);
    expect(fake.exists).toBe(true);
  });

  it("never treats transient cleanup probes as proof that a partial mutation is gone", async () => {
    const fake = new FakeTmux();
    fake.failOption = "@ide_type";
    const original = fake.run;
    fake.run = (args) => {
      try {
        return original(args);
      } catch (error) {
        fake.failCleanupProof = true;
        throw error;
      }
    };
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    expect(fake.exists).toBe(true);
    expect(fake.calls.some((call) => call[0] === "kill-pane")).toBe(false);
  });

  it("fails closed when an external mutation removes cleanup ownership proof", async () => {
    const fake = new FakeTmux();
    fake.failOption = "@ide_type";
    fake.mutateOwnerOnFailure = true;
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    expect(fake.calls.some((call) => call[0] === "kill-pane")).toBe(false);
    expect(fake.exists).toBe(true);
  });

  it("fails closed when an external split invalidates one-pane cleanup proof", async () => {
    const fake = new FakeTmux();
    fake.failOption = "@ide_type";
    const original = fake.run;
    fake.run = (args) => {
      try {
        return original(args);
      } catch (error) {
        fake.paneCount = 2;
        throw error;
      }
    };
    const { authority } = rig({ fake });
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_cleanup_unproven",
    );
    expect(fake.calls.some((call) => call[0] === "kill-pane")).toBe(false);
  });

  it("never duplicates a resource when external mutation invalidates an idempotent replay", async () => {
    const { authority, fake } = rig();
    await authority.create(request());
    fake.options.set("@tmux_ide_pane_id", "pane.external");
    await expect(authority.create(request())).rejects.toSatisfy(
      (error: unknown) => errorCode(error) === "pane_resource_changed",
    );
    expect(fake.creations).toBe(1);
  });

  it("recovers a completed operation after daemon authority restart without duplication", async () => {
    const { authority, fake, registry, resolveHarness } = rig();
    await authority.create(request());
    const nextDaemon = "30000000-0000-4000-8000-000000000003";
    const restarted = new WorkspacePaneCreationAuthority({
      daemonInstanceId: nextDaemon,
      registry,
      io: {
        canonicalProjectDir: () => "/canonical/project",
        runTmux: async (args) => fake.run(args),
        resolveHarness,
        resolveMission: async (_workspace, _root, missionId) => missionId,
        isMissingTmuxTarget: (error) => (error as Error).message.includes("missing"),
        creationFailureCannotHaveMutated: () => false,
      },
    });

    await expect(
      restarted.create(request({ expectedDaemonInstanceId: nextDaemon })),
    ).resolves.toMatchObject({ outcome: "replayed", daemonInstanceId: nextDaemon });
    expect(fake.creations).toBe(1);
  });

  it("resolves mission identity through daemon-owned project state", async () => {
    const resolveMission = vi.fn(async () => {
      throw new WorkspacePaneCreationError("mission_not_found");
    });
    const { authority, fake } = rig({ resolveMission });
    await expect(
      authority.create(
        request({
          intent: {
            kind: "agent",
            workspaceName: "workspace.alpha",
            harnessProfileId: "codex",
            role: "implementer",
            missionId: "mis_missing",
          },
        }),
      ),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "mission_not_found");
    expect(resolveMission).toHaveBeenCalledWith(
      expect.objectContaining({ name: "workspace.alpha" }),
      "/canonical/project",
      "mis_missing",
    );
    expect(fake.creations).toBe(0);
  });

  it("evicts bounded safe failures so a hostile request flood cannot exhaust creation", async () => {
    const { authority, fake } = rig();
    for (let index = 1; index <= 200; index += 1) {
      await expect(
        authority.create(
          request({
            operationId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            intent: { kind: "terminal", workspaceName: "workspace.missing" },
          }),
        ),
      ).rejects.toSatisfy((error: unknown) => errorCode(error) === "workspace_not_found");
    }
    await expect(authority.create(request())).resolves.toMatchObject({ outcome: "created" });
    expect(fake.creations).toBe(1);
  });

  it("rejects capacity instead of forgetting a live success and risking duplication", async () => {
    const { authority, fake } = rig();
    for (let index = 1; index <= 128; index += 1) {
      await authority.create(
        request({
          operationId: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        }),
      );
    }
    await expect(
      authority.create(request({ operationId: "50000000-0000-4000-8000-000000000001" })),
    ).rejects.toSatisfy((error: unknown) => errorCode(error) === "operation_capacity");
    expect(fake.creations).toBe(128);
  });

  it("says that tmux doesn't answer, and forgets no pane, while tmux is silent", async () => {
    const { registry, fake, resolveHarness } = rig();
    let silent = false;
    let questions = 0;
    const authority = new WorkspacePaneCreationAuthority({
      daemonInstanceId: DAEMON,
      registry,
      io: {
        canonicalProjectDir: () => "/canonical/project",
        runTmux: async (args) => {
          questions += 1;
          if (silent) throw new TmuxReadStopped();
          return fake.run(args);
        },
        resolveHarness,
      },
    });
    const numbered = (index: number) =>
      request({ operationId: `60000000-0000-4000-8000-${String(index).padStart(12, "0")}` });
    for (let index = 1; index <= 128; index += 1) await authority.create(numbered(index));
    // A replay asks for its pane, and a new request at the limit for which panes are closed.
    for (const index of [128, 129]) {
      [silent, questions] = [true, 0];
      await expect(authority.create(numbered(index))).rejects.toMatchObject({
        code: "workspace_unavailable",
        message: expect.stringMatching(/^tmux does not answer, so nothing was started/u),
      });
      expect(questions).toBe(1);
    }
    silent = false;
    await expect(authority.create(numbered(128))).resolves.toMatchObject({ outcome: "replayed" });
    expect(fake.creations).toBe(128);
  });

  it("retires only proven-missing successful resources when capacity is under pressure", async () => {
    const { authority, fake } = rig();
    await authority.create(request());
    fake.missingTargets.add("%7");
    for (let index = 2; index <= 128; index += 1) {
      await authority.create(
        request({
          operationId: `60000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        }),
      );
    }
    await expect(
      authority.create(request({ operationId: "70000000-0000-4000-8000-000000000001" })),
    ).resolves.toMatchObject({ outcome: "created" });
    expect(fake.creations).toBe(129);
  });
});
