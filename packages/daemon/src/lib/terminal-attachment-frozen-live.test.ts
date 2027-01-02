/**
 * tmux freezes while a grouped terminal comes or goes, while a split is resized
 * or while another server is taken in (#1238). The daemon goes on for everybody
 * else, a stop doesn't wait for tmux, and no window changes its size.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import {
  TERMINAL_ATTACHMENT_ISSUE_PATH,
  TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
  TerminalAttachmentIssueResultSchemaZ,
} from "@tmux-ide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "./daemon-embed.ts";
import { createGuardedNativeSplitResize } from "./guarded-native-split-resize.ts";
import { createServerGenerationFencedTmuxAsyncRunner } from "./tmux-server-generation-runner.ts";
import { createNativeTmuxServerOwner } from "./tmux-server-owner.ts";
import { createTmuxServerProbe } from "./tmux-server-registration.ts";
import { _setDefaultWorkspaceRegistryForTests, WorkspaceRegistry } from "./workspace-registry.ts";
import { processId, sendSignal } from "../../test-support/process-signal.ts";

const found = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const token = `owner-${randomUUID()}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!found).sequential.each([
  ["room", false],
  ["no room", true],
])("beside a frozen tmux whose queue has %s", { timeout: 60_000 }, (_, full) => {
  const executable = found && realpathSync(found);
  let root = "";
  let socket = "";
  let serverPid = 0;
  let thaw: ReturnType<typeof spawn> | null = null;
  let handle: EmbeddedDaemonHandle | null = null;
  const waiting: Socket[] = [];
  const saved = new Map<string, string | undefined>();

  const tmux = (...args: string[]) =>
    execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
      env: { ...process.env, TMUX: "" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  const sessions = () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort();
  const size = () => tmux("display-message", "-p", "-t", "=work:", "#{window_layout}");

  /** By itself after a while, or a daemon that waits for tmux would stop this test too. */
  const freeze = async () => {
    const line = `sleep 25; kill -CONT ${processId(serverPid)}`;
    thaw = spawn("/bin/sh", ["-c", line], { stdio: "ignore", detached: true });
    sendSignal(serverPid, "SIGSTOP");
    // Until the system refuses. On Linux the next client waits, on macOS it is refused.
    for (let connected = full; connected; ) {
      const client = createConnection({ path: socket });
      waiting.push(client);
      connected = await new Promise<boolean>((resolve) => {
        client.once("connect", () => resolve(true));
        client.on("error", () => resolve(false));
      });
    }
  };
  const goOn = () => {
    if (thaw?.pid) process.kill(-thaw.pid, "SIGKILL");
    thaw = null;
    if (serverPid) sendSignal(serverPid, "SIGCONT");
    for (const client of waiting.splice(0)) client.destroy();
  };
  /** What came of `work`, which must not hold up this process, and how long it took. */
  const besideOthers = async <T>(work: () => Promise<T>) => {
    let last = performance.now();
    let longest = 0;
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const from = performance.now();
    const [result] = await Promise.allSettled([work()]);
    await pause(20);
    clearInterval(timer);
    // A call that blocks takes at least 2 s here.
    expect(longest).toBeLessThan(1_000);
    return { result, took: performance.now() - from };
  };

  beforeEach(async () => {
    root = realpathSync(mkdtempSync("/tmp/tmux-frozen-view-"));
    socket = join(root, "s");
    for (const [key, value] of Object.entries({
      TMUX: undefined,
      TMUX_PANE: undefined,
      HOME: root,
      TMUX_IDE_HOME: join(root, "home"),
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: socket,
      TMUX_IDE_TMUX_SOCKET_NAME: undefined,
      TMUX_IDE_SESSION: undefined,
      TMUX_IDE_TMUX_BIN: executable,
      TMUX_IDE_PORT_FORWARD: "off",
    })) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    tmux("new-session", "-d", "-x", "90", "-y", "25", "-s", "work", "exec cat");
    tmux("split-window", "-h", "-t", "=work:", "exec cat");
    tmux("set-option", "-w", "-t", "=work:", "@tmux_ide_window_id", "window.one");
    tmux("set-option", "-p", "-t", "=work:0.0", "@tmux_ide_pane_id", "pane.one");
    tmux("set-option", "-p", "-t", "=work:0.1", "@tmux_ide_pane_id", "pane.two");
    serverPid = Number(tmux("display-message", "-p", "#{pid}"));
  });

  afterEach(async () => {
    goOn();
    await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
    handle = null;
    _setDefaultWorkspaceRegistryForTests(null);
    spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  describe("a grouped terminal", () => {
    beforeEach(async () => {
      const registry = new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => ["work"],
      });
      registry.add({ name: "work", sessionName: "work", projectDir: root });
      _setDefaultWorkspaceRegistryForTests(registry);
      handle = await startEmbeddedDaemon({ localBypassToken: token, silent: true });
    });

    /** Asks for a terminal, and returns what attaches it and then gives the first message. */
    const terminal = async () => {
      const requestId = randomUUID();
      const response = await fetch(`${handle!.apiBaseUrl}${TERMINAL_ATTACHMENT_ISSUE_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: "tmux-ide://app",
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "test-host:frozen",
          "X-Tmux-Ide-Request-Id": requestId,
        },
        body: JSON.stringify({
          requestId,
          expectedDaemonInstanceId: handle!.instanceId,
          attachment: {
            protocolVersion: TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
            target: { workspaceName: "work", semanticPaneId: "pane.one" },
            viewerMode: "interactive",
            geometryOwnership: "passive",
            viewport: { cols: 60, rows: 12 },
          },
        }),
      });
      const issued = TerminalAttachmentIssueResultSchemaZ.parse(await response.json());
      if (issued.status !== "issued") throw new Error(issued.error.code);
      const { webSocketUrl, subprotocol, redemptionTicket } = issued.descriptor;
      const client = new WebSocket(webSocketUrl, subprotocol, { origin: "tmux-ide://app" });
      await new Promise((open, fail) => client.once("open", open).once("error", fail));
      const attach = () =>
        new Promise<string>((resolve) => {
          client.once("close", () => resolve("closed"));
          client.on("message", (data, isBinary) => {
            if (!isBinary) resolve((JSON.parse(String(data)) as { type: string }).type);
          });
          client.send(
            JSON.stringify({
              type: "redeem",
              protocolVersion: TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
              ticket: redemptionTicket,
              requestId,
              daemonInstanceId: handle!.instanceId,
            }),
          );
        });
      return { client, attach };
    };

    it("doesn't open, and leaves nothing behind", async () => {
      const before = size();
      const { attach } = await terminal();
      await freeze();
      const { result } = await besideOthers(attach);
      expect(result).not.toEqual({ status: "fulfilled", value: "ready" });
      goOn();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 15_000 });
      expect(size()).toBe(before);
      const again = await terminal();
      expect(await again.attach()).toBe("ready");
      again.client.close();
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 15_000 });
    });

    it("doesn't hold up a stop, and the next start removes its view", async () => {
      const { client, attach } = await terminal();
      expect(await attach()).toBe("ready");
      expect(sessions()).toHaveLength(2);
      const before = size();
      await freeze();
      const stopping = handle!;
      handle = null;
      const { took } = await besideOthers(async () => {
        client.terminate();
        await stopping.stop({ gracefulMs: 100 });
      });
      expect(took).toBeLessThan(8_000);
      goOn();
      expect(size()).toBe(before);
      handle = await startEmbeddedDaemon({ localBypassToken: token, silent: true });
      expect(sessions()).toEqual(["work"]);
    });

    // No frozen tmux here: each one left behind would keep a terminal of the Mac's 511.
    it.skipIf(full)("leaves no tmux behind when its client is cut off", async () => {
      const programs = () =>
        spawnSync("ps", ["-axo", "pid=,ppid=,stat=,command="], { encoding: "utf8" })
          .stdout.split("\n")
          .map((line) => line.trim())
          .filter((line) => line.split(/\s+/u)[1] === String(process.pid) && /tmux/u.test(line))
          .map((line) => line.split(/\s+/u)[0]!);
      const before = new Set(programs());
      for (let each = 0; each < 8; each += 1) {
        const { client, attach } = await terminal();
        expect(await attach()).toBe("ready");
        await pause(300);
        client.terminate();
      }
      await vi.waitFor(() => expect(sessions()).toEqual(["work"]), { timeout: 10_000 });
      await vi.waitFor(
        () => expect(programs().filter((program) => !before.has(program))).toEqual([]),
        { timeout: 5_000, interval: 100 },
      );
    });
  });

  it("another server's owner gives up, and at once when the daemon stops", async () => {
    const seen = await createTmuxServerProbe(executable)({ kind: "path", path: socket });
    const start = (signal?: AbortSignal) =>
      createNativeTmuxServerOwner({
        environmentId: randomUUID(),
        serverId: `tmux-server.${randomUUID().replaceAll("-", "")}`,
        generation: randomUUID(),
        tmuxAuthority: seen!.authority,
        nativeServerIdentity: seen!.nativeServerIdentity,
        stateDirectory: join(root, "state"),
        webSocketUrl: "ws://127.0.0.1:1/v2/terminal/pane-streams/redeem",
        ...(signal ? { signal } : {}),
      });
    await freeze();
    const late = await besideOthers(() => start());
    expect(late.result.status).toBe("rejected");
    const stopped = await besideOthers(() => start(AbortSignal.timeout(200)));
    expect(stopped.result.status).toBe("rejected");
    expect(stopped.took).toBeLessThan(2_000);
  });

  it.skipIf(full)("a stop doesn't wait for the first list of an owner", async () => {
    const frozen = join(root, "frozen");
    const program = join(root, "tmux");
    // It answers until the owner asks for the sessions.
    writeFileSync(
      program,
      `#!/bin/sh
case "$*" in *tmux-ide-session-v2*) : > '${frozen}'; kill -STOP ${processId(serverPid)};; esac
exec '${executable}' "$@"
`,
      { mode: 0o755 },
    );
    const seen = await createTmuxServerProbe(program)({ kind: "path", path: socket });
    const stop = new AbortController();
    const { result, took } = await besideOthers(async () => {
      const made = createNativeTmuxServerOwner({
        environmentId: randomUUID(),
        serverId: `tmux-server.${randomUUID().replaceAll("-", "")}`,
        generation: randomUUID(),
        tmuxAuthority: seen!.authority,
        nativeServerIdentity: seen!.nativeServerIdentity,
        stateDirectory: join(root, "state"),
        webSocketUrl: "ws://127.0.0.1:1/v2/terminal/pane-streams/redeem",
        signal: stop.signal,
      });
      made.catch(() => undefined);
      await vi.waitFor(() => expect(existsSync(frozen)).toBe(true), { timeout: 5_000 });
      stop.abort();
      const from = performance.now();
      await made.catch(() => undefined);
      return performance.now() - from;
    });
    expect(took).toBeLessThan(10_000);
    expect(result).toMatchObject({ status: "fulfilled" });
    expect((result as PromiseFulfilledResult<number>).value).toBeLessThan(1_000);
  });

  it("a split keeps its size", async () => {
    const [sessionId = "", windowId = "", paneId = "", layout = ""] = tmux(
      "display-message",
      "-p",
      "-t",
      "=work:0.0",
      "#{session_id}\t#{window_id}\t#{pane_id}\t#{window_layout}",
    ).split("\t");
    const seen = await createTmuxServerProbe(executable)({ kind: "path", path: socket });
    const serverEpoch = randomUUID();
    const observation = {
      nativeServerEpoch: serverEpoch,
      ownedOperationTransport: true,
      ownedOperationEpochGuard: true,
      ownedOperationPaneGuard: true,
      ownedOperationSessionGuard: true,
    };
    const run = createServerGenerationFencedTmuxAsyncRunner(
      seen!.authority,
      seen!.nativeServerIdentity!,
    );
    const resize = createGuardedNativeSplitResize({
      observation: () => observation as never,
      runPinnedTmux: run,
    });
    await freeze();
    const { result, took } = await besideOthers(() =>
      resize(
        { sessionId, windowId, expectedLayout: layout, path: [0], axis: "cols", boundary: 20 },
        {
          operationId: randomUUID(),
          serverEpoch,
          session: { id: sessionId, created: "1", name: "work" },
          anchor: { paneId, paneBirthId: "8" },
          authorizeBeforeEffect: () => undefined,
        },
      ),
    );
    expect(result).toMatchObject({ value: { status: "refused", reason: "unsupported" } });
    // It did ask tmux. A full queue refuses at once on macOS.
    if (!full) expect(took).toBeGreaterThan(3_000);
    goOn();
    expect(size()).toBe(layout);
  });
});
