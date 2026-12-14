/**
 * Unit tests for the doctor's pure "agent integrations" row builder. The row
 * text depends only on a DiscoveredAgent[], so no io is needed here.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentLaunch } from "./chat/agent-process.ts";
import {
  agentIntegrationRows,
  chatAgentRow,
  chatAgentRows,
  claudeCodeRow,
  claudeLoginRow,
  daemonProvenanceRow,
  hooksTargetRow,
  tmuxServerSocketRow,
  plainTmuxRow,
  snapshotRow,
  tmuxFeaturesRow,
} from "./doctor.ts";
import type { DiscoveredAgent } from "./lib/agent-discovery.ts";
import type { DaemonProvenanceReport } from "./lib/daemon-provenance.ts";

const agent = (over: Partial<DiscoveredAgent>): DiscoveredAgent => ({
  id: "x",
  bin: "x",
  integration: false,
  path: "/usr/bin/x",
  installed: false,
  capture: null,
  captureActive: false,
  ...over,
});

describe("chat agent rows (#933)", () => {
  const shared = {
    source: "shared",
    command: "/opt/node/bin/node",
    args: ["/d/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"],
    version: "0.114.0",
    dir: "/d",
  } as const;
  const onPath = { source: "path", command: "claude-agent-acp", args: [] } as const;

  it("names the claude a chat runs, or why it can't", () => {
    expect(claudeCodeRow({ ok: true, path: "/u/.local/bin/claude", version: "2.1.334" })).toEqual({
      label: "Claude Code for chat",
      pass: true,
      detail: "/u/.local/bin/claude 2.1.334",
      optional: true,
    });
    expect(claudeCodeRow({ ok: false, reason: "too old" })).toMatchObject({
      pass: false,
      detail: "too old",
    });
  });

  it("passes only once the agent starts a session", () => {
    expect(chatAgentRow(shared, { kind: "ready", agent: "claude-agent-acp 0.114.0" })).toEqual({
      label: "chat agent (Claude Code)",
      pass: true,
      detail: "claude-agent-acp 0.114.0 (/d) — starts a session",
      optional: true,
    });
    expect(
      chatAgentRow(shared, {
        kind: "session_refused",
        agent: null,
        message: "Claude native binary not found",
      }),
    ).toMatchObject({
      pass: false,
      detail:
        "claude-agent-acp 0.114.0 (/d) — started, but refused a session: Claude native binary not found",
    });
    expect(chatAgentRow(shared, null)).toMatchObject({
      pass: false,
      detail: "claude-agent-acp 0.114.0 (/d) — not checked: chat needs Claude Code first",
    });
  });

  it("names the fix when the agent is missing, out of date, or its install failed", () => {
    const row = chatAgentRow(onPath, {
      kind: "not_started",
      exit: { kind: "spawn_failed", message: "spawn claude-agent-acp ENOENT" },
      stderr: null,
    });
    expect(row).toMatchObject({
      pass: false,
      detail:
        "Chat couldn't start Claude Code's chat agent: it isn't installed. Run: tmux-ide doctor --agents --fix",
    });
    expect(
      chatAgentRow({ ...shared, version: "0.100.0" }, { kind: "ready", agent: null }).detail,
    ).toBe(
      "claude-agent-acp 0.100.0 (/d) — starts a session; tmux-ide doctor --agents --fix installs 0.114.0",
    );
    expect(
      chatAgentRow(onPath, { kind: "ready", agent: null }, { ok: false, reason: "npm failed" }),
    ).toMatchObject({ pass: false, detail: "npm failed" });
  });

  it("quotes the agent when it exits before it answers, and flags silence", () => {
    expect(
      chatAgentRow(shared, {
        kind: "not_started",
        exit: { kind: "exited", code: 1, signal: null },
        stderr: "SyntaxError: bad",
      }).detail,
    ).toBe(
      "Chat couldn't start Claude Code's chat agent: it exited with code 1 before it answered. It said: SyntaxError: bad",
    );
    expect(
      chatAgentRow(onPath, { kind: "silent", afterMs: 15_000, step: "session" }),
    ).toMatchObject({
      pass: false,
      detail: "claude-agent-acp from the PATH — didn't answer session/new in 15 s",
    });
  });

  it("says how to log in when Claude is signed out", () => {
    expect(claudeLoginRow({ kind: "signed_out", label: "Signed out" })).toMatchObject({
      label: "Claude login for chat",
      pass: false,
      detail: "signed out — run claude and log in, then start a new chat",
    });
    expect(
      claudeLoginRow({ kind: "subscription", plan: "max", label: "Claude Max subscription" }),
    ).toMatchObject({ pass: true, detail: "Claude Max subscription" });
  });
});

describe("the doctor's chat checks, end to end (#933)", () => {
  /** A machine with `claude` only on the PATH, no CLAUDE_CODE_EXECUTABLE, and no shared copy. */
  function machine() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "doctor-933-")));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const claude = join(bin, "claude");
    writeFileSync(claude, "#!/bin/sh\necho '2.1.334 (Claude Code)'\n");
    chmodSync(claude, 0o755);
    const env = { HOME: join(root, "home"), PATH: `${bin}:/usr/bin:/bin` };
    return { root, claude, env, dir: join(root, "claude-acp") };
  }
  const layOut = (copy: string) => {
    const pkg = join(copy, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ version: "0.114.0", bin: "dist/index.js" }),
    );
    writeFileSync(join(pkg, "dist", "index.js"), "");
  };

  it("--fix installs, then probes the new copy with CLAUDE_CODE_EXECUTABLE set", async () => {
    const { root, claude, env, dir } = machine();
    try {
      const probed: AgentLaunch[] = [];
      const rows = await chatAgentRows({
        fix: true,
        env,
        dir,
        install: async (target) => {
          layOut(join(target, "0.114.0"));
          return { ok: true };
        },
        probe: async (launch) => {
          probed.push(launch);
          return { kind: "ready", agent: null };
        },
        probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
      });
      expect(probed).toHaveLength(1);
      expect(probed[0]!.env.CLAUDE_CODE_EXECUTABLE).toBe(claude);
      expect(probed[0]!.args[0]).toBe(
        join(
          dir,
          "0.114.0",
          "node_modules",
          "@agentclientprotocol",
          "claude-agent-acp",
          "dist",
          "index.js",
        ),
      );
      expect(rows.map((row) => [row.label, row.pass, row.detail])).toEqual([
        ["Claude Code for chat", true, `${claude} 2.1.334`],
        [
          "chat agent (Claude Code)",
          true,
          `claude-agent-acp 0.114.0 (${join(dir, "0.114.0")}) — starts a session`,
        ],
        ["Claude login for chat", true, "Claude API key"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--fix leaves a current copy alone, and an old claude isn't probed", async () => {
    const { root, claude, env, dir } = machine();
    try {
      layOut(join(dir, "0.114.0"));
      writeFileSync(claude, "#!/bin/sh\necho '2.1.325 (Claude Code)'\n");
      const rows = await chatAgentRows({
        fix: true,
        env,
        dir,
        install: async () => {
          throw new Error("must not reinstall a current copy");
        },
        probe: async () => {
          throw new Error("must not probe without a usable claude");
        },
        probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
      });
      expect(rows[0]).toMatchObject({ pass: false, detail: expect.stringContaining("is 2.1.325") });
      expect(rows[1]).toMatchObject({
        pass: false,
        detail: `claude-agent-acp 0.114.0 (${join(dir, "0.114.0")}) — not checked: chat needs Claude Code first`,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("without --fix installs nothing and names the fix", async () => {
    const { root, env, dir } = machine();
    try {
      const rows = await chatAgentRows({
        fix: false,
        env,
        dir,
        install: async () => {
          throw new Error("must not install");
        },
        probe: async () => ({
          kind: "not_started",
          exit: { kind: "spawn_failed", message: "spawn claude-agent-acp ENOENT" },
          stderr: null,
        }),
        probeLogin: async () => ({ kind: "api_key", label: "Claude API key" }),
      });
      expect(rows[1]).toMatchObject({
        pass: false,
        detail:
          "Chat couldn't start Claude Code's chat agent: it isn't installed. Run: tmux-ide doctor --agents --fix",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("agentIntegrationRows", () => {
  it("omits agents absent from PATH (no noise)", () => {
    const rows = agentIntegrationRows([
      agent({ id: "gemini", integration: false, path: null }),
      agent({ id: "claude", integration: true, path: null }),
    ]);
    expect(rows).toEqual([]);
  });

  it("renders an installed claude as a passing ✓ row", () => {
    const rows = agentIntegrationRows([
      agent({ id: "claude", integration: true, path: "/bin/claude", installed: true }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.label).toBe("agent: claude");
    expect(rows[0]!.pass).toBe(true);
    expect(rows[0]!.optional).toBe(true);
    expect(rows[0]!.detail).toContain("integration installed");
  });

  it("renders a present-but-uninstalled claude as a ○ hint pointing at the installer", () => {
    const rows = agentIntegrationRows([
      agent({ id: "claude", integration: true, path: "/bin/claude", installed: false }),
    ]);
    expect(rows[0]!.pass).toBe(false); // ○, not ✓
    expect(rows[0]!.optional).toBe(true); // never fails the overall check
    expect(rows[0]!.detail).toContain("tmux-ide integration install claude");
  });

  it("renders a non-integrated agent as a passing screen-manifest row", () => {
    const rows = agentIntegrationRows([
      agent({ id: "opencode", integration: false, path: "/bin/opencode" }),
    ]);
    expect(rows[0]!.label).toBe("agent: opencode");
    expect(rows[0]!.pass).toBe(true);
    expect(rows[0]!.detail).toContain("screen-manifest");
    expect(rows[0]!.detail).toContain("no lifecycle integration");
  });

  it("keeps every row optional so discovery never fails doctor overall", () => {
    const rows = agentIntegrationRows([
      agent({ id: "claude", integration: true, path: "/bin/claude", installed: false }),
      agent({ id: "codex", integration: false, path: "/bin/codex" }),
    ]);
    expect(rows.every((r) => r.optional)).toBe(true);
  });
});

describe("tmuxServerSocketRow", () => {
  it("names the daemon's socket and passes when the shell's tmux means the same server", () => {
    expect(tmuxServerSocketRow({}, 501)).toEqual({
      label: "tmux server",
      pass: true,
      detail: "the daemon uses /tmp/tmux-501/default",
      optional: true,
    });
    // macOS spells the same directory two ways.
    expect(tmuxServerSocketRow({ TMUX: "/private/tmp/tmux-501/default,14910,0" }, 501).pass).toBe(
      true,
    );
    expect(tmuxServerSocketRow({ TMUX_TMPDIR: "/tmp" }, 501).pass).toBe(true);
  });

  it("warns when TMUX_TMPDIR puts this shell's tmux where the daemon does not look", () => {
    const row = tmuxServerSocketRow({ TMUX_TMPDIR: "/Users/u/.tmux-sockets" }, 501);
    expect(row).toMatchObject({ label: "tmux server", pass: false, optional: true });
    expect(row.detail).toContain("this shell's tmux uses /Users/u/.tmux-sockets/tmux-501/default");
    expect(row.detail).toContain("a background daemon uses /tmp/tmux-501/default");
    expect(row.detail).toContain("the daemon ignores it");
    expect(row.detail).toContain(
      "TMUX_IDE_TMUX_SOCKET_PATH=/Users/u/.tmux-sockets/tmux-501/default",
    );
    expect(row.detail).toContain("or unset TMUX_TMPDIR");
  });

  it("warns inside a tmux that was started on its own socket", () => {
    const row = tmuxServerSocketRow({ TMUX: "/Users/u/work.sock,77,0" }, 501);
    expect(row.pass).toBe(false);
    expect(row.detail).toContain("this shell is inside a tmux on another socket");
    expect(row.detail).toContain("TMUX_IDE_TMUX_SOCKET_PATH=/Users/u/work.sock");
    expect(row.detail).not.toContain("unset TMUX_TMPDIR");
  });

  it("reports an explicit socket as the daemon's, whatever the shell uses", () => {
    expect(
      tmuxServerSocketRow(
        { TMUX_IDE_TMUX_SOCKET_PATH: "/Users/u/work.sock", TMUX_TMPDIR: "/elsewhere" },
        501,
      ),
    ).toMatchObject({ pass: true, detail: "the daemon uses /Users/u/work.sock (set explicitly)" });
    expect(tmuxServerSocketRow({ TMUX_IDE_TMUX_SOCKET_NAME: "work" }, 501).detail).toBe(
      "the daemon uses /tmp/tmux-501/work (set explicitly)",
    );
  });

  it("never fails doctor overall", () => {
    expect(tmuxServerSocketRow({ TMUX_TMPDIR: "/x" }, 0).optional).toBe(true);
  });
});

describe("hooksTargetRow", () => {
  const path = "/home/u/.claude/settings.json";

  it("passes with the bare path when the file exists and is writable", () => {
    const row = hooksTargetRow({ settingsPath: path, fileExists: true, writable: true });
    expect(row.pass).toBe(true);
    expect(row.detail).toBe(path);
  });

  it("passes with a 'will be created' note when the file is absent but creatable", () => {
    const row = hooksTargetRow({ settingsPath: path, fileExists: false, writable: true });
    expect(row.pass).toBe(true);
    expect(row.detail).toContain("will be created");
  });

  it("fails with a plain fix hint (permissions + env override) when not writable", () => {
    const row = hooksTargetRow({ settingsPath: path, fileExists: true, writable: false });
    expect(row.pass).toBe(false);
    expect(row.detail).toContain(path);
    expect(row.detail).toContain("chown/chmod");
    expect(row.detail).toContain("TMUX_IDE_CLAUDE_SETTINGS");
  });

  it("never fails doctor overall (always optional)", () => {
    for (const fileExists of [true, false]) {
      for (const writable of [true, false]) {
        expect(hooksTargetRow({ settingsPath: path, fileExists, writable }).optional).toBe(true);
      }
    }
  });
});

describe("notifierRow", () => {
  it("passes when the bundled native helper is present", async () => {
    const { notifierRow } = await import("./doctor.ts");
    const row = notifierRow(true);
    expect(row.pass).toBe(true);
    expect(row.optional).toBe(true);
    expect(row.detail).toContain("branded banners");
  });

  it("suggests reinstalling when the release helper is absent", async () => {
    const { notifierRow } = await import("./doctor.ts");
    const row = notifierRow(false);
    expect(row.pass).toBe(false);
    expect(row.optional).toBe(true); // informational — never fails doctor
    expect(row.detail).toContain("reinstall tmux-ide");
    expect(row.detail).toContain("AppleScript");
  });
});

describe("runtime prerequisites", () => {
  it("requires Node 24 while accepting newer runtimes", async () => {
    const { nodeVersionRow } = await import("./doctor.ts");
    expect(nodeVersionRow("20.20.2").pass).toBe(false);
    expect(nodeVersionRow("22.23.1")).toMatchObject({
      pass: false,
      label: "Node.js ≥ 24",
      detail: "Node 22.23.1 (need ≥ 24)",
    });
    expect(nodeVersionRow("24.0.0").pass).toBe(true);
    expect(nodeVersionRow("25.1.0").pass).toBe(true);
  });
  it("accepts absent optional configuration but fails malformed present configuration", async () => {
    const { workspaceConfigRow } = await import("./doctor.ts");
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "doctor-configless-"));
    try {
      expect(await workspaceConfigRow(root)).toMatchObject({
        pass: true,
        detail: "absent (optional; configless mode)",
      });
      mkdirSync(join(root, ".tmux-ide"));
      writeFileSync(join(root, ".tmux-ide/workspace.yml"), "version: [malformed");
      expect(await workspaceConfigRow(root)).toMatchObject({ pass: false, optional: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("daemonProvenanceRow", () => {
  const namespace = {
    mode: "test",
    stateHome: "/s",
    daemonInfoDir: "/s",
    logsDir: "/s/logs",
    recordPath: "/s/daemon.json",
  };
  const daemon: NonNullable<DaemonProvenanceReport["daemon"]> = {
    instanceId: "11111111-1111-4111-8111-111111111111",
    productVersion: "2.9.0",
    protocolVersion: 2,
    pid: 4242,
    port: 4010,
    bindHostname: "127.0.0.1",
    startedAt: "2026-09-20T00:00:00.000Z",
    supervisionId: "tmux-ide.service",
    liveness: "alive",
    launcher: "headless",
    supervisor: "systemd",
    parentPid: 1,
    provenanceRecorded: true,
    logs: { stdout: { kind: "socket" }, stderr: { kind: "socket" } },
    logDestination: "systemd journal (socket; use journalctl)",
    provenanceWarnings: [],
  };
  const report = (over: Partial<DaemonProvenanceReport>): DaemonProvenanceReport => ({
    generatedAt: "2026-09-21T00:00:00.000Z",
    status: "running",
    namespace,
    record: { status: "valid" },
    daemon,
    logFiles: [],
    warnings: [],
    ...over,
  });

  it("summarizes a running daemon with its real log destination and stale-log count", () => {
    const row = daemonProvenanceRow(
      report({
        logFiles: [
          {
            path: "/s/headless.out",
            bytes: 1,
            lastWriteAt: "2026-09-01T00:00:00.000Z",
            dev: 1,
            ino: 1,
            pid: 99,
            status: "historical",
            reason: "dead",
          },
        ],
      }),
    );
    expect(row.pass).toBe(true);
    expect(row.optional).toBe(true);
    expect(row.detail).toBe(
      "running v2.9.0 pid 4242 (systemd) · logs → systemd journal (socket; use journalctl) — 1 historical log file (see `tmux-ide daemon info`)",
    );
  });

  it("flags a stale record and an invalid record as ○ rows", () => {
    expect(daemonProvenanceRow(report({ status: "stale-record" }))).toMatchObject({
      pass: false,
      optional: true,
      detail: "record names pid 4242 (v2.9.0) but it is not running",
    });
    expect(
      daemonProvenanceRow(
        report({
          status: "record-invalid",
          daemon: null,
          record: { status: "invalid", reason: "symlink", detail: "x" },
        }),
      ).detail,
    ).toBe("record invalid (symlink)");
  });

  it("treats no daemon as healthy", () => {
    expect(
      daemonProvenanceRow(
        report({ status: "not-running", daemon: null, record: { status: "missing" } }),
      ),
    ).toMatchObject({
      pass: true,
      detail: "not running",
    });
    expect(
      daemonProvenanceRow(
        report({
          status: "not-running",
          daemon: null,
          record: {
            status: "reserved",
            supervisionId: "svc",
            reservedAt: "2026-09-20T00:00:00.000Z",
          },
        }),
      ).detail,
    ).toBe("not running (reserved for supervisor svc)");
  });
});

describe("tmux features row", () => {
  const CAPABILITY = JSON.stringify({
    schemaVersion: 1,
    capability: "split-resize-v1",
    sessionMembership: "exact-session-link-v1",
    maxDepth: 64,
    maxLeaves: 512,
    maxGrid: 4096,
  });
  const fail = (stderr: string) => {
    throw Object.assign(new Error("Command failed"), { stderr });
  };
  const bundled = (args: readonly string[]) =>
    args[0] === "tmux-ide-resize-split" ? CAPABILITY : "{}";
  const stock = (args: readonly string[]) => fail(`unknown command: ${args[0]}\n`);
  const none = () => fail("no server running on /tmp/s\n");
  it("names stock tmux and bundled tmux from the running server", () => {
    expect(tmuxFeaturesRow(stock, bundled).detail).toBe(
      "stock tmux: reduced features (tab positions in saved output are reconstructed); run `tmux-ide servers upgrade` to move it to tmux-ide's own tmux",
    );
    expect(tmuxFeaturesRow(bundled, stock).detail).toBe("bundled tmux: full features");
    expect(tmuxFeaturesRow(stock, bundled)).toMatchObject({ pass: true, optional: true });
  });
  it("asks the binary only when no server is running", () => {
    expect(tmuxFeaturesRow(none, stock).detail).toBe(
      "stock tmux: reduced features (tab positions in saved output are reconstructed)",
    );
    expect(tmuxFeaturesRow(none, bundled).detail).toBe("bundled tmux: full features");
    expect(tmuxFeaturesRow(() => fail("error connecting to /tmp/s\n"), stock).detail).toBe(
      "stock tmux: reduced features (tab positions in saved output are reconstructed)",
    );
  });
  it("names an older tmux-ide tmux that lacks only the split command", () => {
    const eventsOnly = (args: readonly string[]) =>
      args[0] === "tmux-ide-events" ? "{}" : fail(`unknown command: ${args[0]}\n`);
    expect(tmuxFeaturesRow(eventsOnly, bundled)).toMatchObject({
      pass: true,
      detail:
        "older tmux-ide tmux: reduced features; run `tmux-ide servers upgrade` to move it to tmux-ide's own tmux",
    });
  });
  it("does not guess when the split command is missing and the journal probe fails", () => {
    const journalTimesOut = (args: readonly string[]) =>
      args[0] === "tmux-ide-events"
        ? fail("spawnSync tmux ETIMEDOUT")
        : fail(`unknown command: ${args[0]}\n`);
    expect(tmuxFeaturesRow(journalTimesOut, bundled)).toMatchObject({
      pass: false,
      detail: "could not read the tmux server's features",
    });
  });
  it("gives the mirror's verdict for a build with only some commands", () => {
    const splitOnly = (args: readonly string[]) =>
      args[0] === "tmux-ide-resize-split" ? CAPABILITY : fail(`unknown command: ${args[0]}\n`);
    const oldCapability = (args: readonly string[]) =>
      args[0] === "tmux-ide-resize-split" ? '{"schemaVersion":1}' : "{}";
    for (const probe of [splitOnly, oldCapability]) {
      const row = tmuxFeaturesRow(probe, bundled);
      expect(row.pass).toBe(false);
      expect(row.detail).toBe("this tmux has only some tmux-ide commands: no pane dividers");
    }
  });
  it("never calls another failure stock", () => {
    const row = tmuxFeaturesRow(() => fail("something else\n"), stock);
    expect(row.pass).toBe(false);
    expect(row.detail).not.toContain("stock");
  });
});

describe("plain tmux row", () => {
  it("names what a plain tmux runs, and never fails doctor for it", () => {
    expect(plainTmuxRow("/opt/homebrew/bin/tmux", "/b/tmux")).toMatchObject({
      pass: true,
      optional: true,
      detail:
        "/opt/homebrew/bin/tmux; if it starts the server, features drop (see docs: tmux upgrade)",
    });
    expect(plainTmuxRow("/b/tmux", "/b/tmux").detail).toBe("tmux-ide's own tmux (/b/tmux)");
    expect(plainTmuxRow(null, "/b/tmux").detail).toMatch(/not on PATH/);
  });
});

describe("crash snapshot row", () => {
  const NOW = Date.parse("2026-11-10T09:00:00Z");
  const saved = (savedAt: string, ...names: string[]) => ({
    savedAt,
    sessions: names.map((name) => ({ name })),
  });
  it("fails when the snapshot misses running sessions, naming its age (the 2 Nov Spark case)", () => {
    const row = snapshotRow(saved("2026-11-02T14:16:05Z", "api"), ["api", "web", "docs"], NOW);
    expect(row.pass).toBe(false);
    expect(row.detail).toMatch(/^7 days old; misses 2 running sessions \(web, docs\)/);
    expect(row.detail).toMatch(
      /The background service writes it within a minute while it runs; without the service, `tmux-ide adopt --all` starts a writer$/,
    );
  });
  it("says a restore point is kept, what it holds and how to release it", () => {
    const serverStart = Date.parse("2026-11-10T08:00:00Z");
    const row = snapshotRow(
      saved("2026-11-09T09:00:00Z", "api", "web", "docs"),
      ["web", "scratch"],
      NOW,
      serverStart,
    );
    expect(row.pass).toBe(false);
    expect(row.detail).toBe(
      "restore point kept: saved 1 days old, before this tmux server started; 2 of its sessions are not running (api, docs). `tmux-ide restore` brings them back; delete snapshot.json to let a new snapshot replace it",
    );
    // The same snapshot on the server that saved it is an ordinary stale snapshot.
    expect(
      snapshotRow(
        saved("2026-11-09T09:00:00Z", "api"),
        ["web"],
        NOW,
        Date.parse("2026-11-01T00:00:00Z"),
      ).detail,
    ).toMatch(/^1 days old; misses 1 running session \(web\)/);
  });
  it("passes when it covers every running session", () => {
    const row = snapshotRow(saved("2026-11-10T08:58:00Z", "api", "web"), ["web", "api"], NOW);
    expect(row).toMatchObject({ pass: true, detail: "2 min old, covers every running session" });
  });
  it("fails with no snapshot while sessions run, passes with none and no sessions", () => {
    expect(snapshotRow(null, ["api"], NOW).pass).toBe(false);
    expect(snapshotRow(null, [], NOW).pass).toBe(true);
  });
});
