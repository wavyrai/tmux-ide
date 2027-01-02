/**
 * A tmux server that doesn't answer still has its sessions. The daemon must not
 * call them gone: not after a time limit, and not when the server's queue is
 * full and the system refuses with the words of a server that doesn't run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import {
  PANE_STREAM_ISSUE_PATH,
  PANE_STREAM_PROTOCOL_VERSION,
  PaneStreamIssueResultSchemaZ,
} from "@tmux-ide/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createTmuxProcessCounter } from "../../../test-support/tmux-process-counter.ts";
import { fleetSessionIdForName } from "../../command-center/resources/fleet-catalog.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import {
  getDefaultWorkspaceRegistry,
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../workspace-registry.ts";
import { endTestServer, testServer, type TestServer } from "../../../test-support/end-server.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe
  .skipIf(!executable)
  .sequential("a daemon whose tmux is frozen", { timeout: 60_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-slow-");
    const socket = join(root, "s");
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    const waiting: Socket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let serverPid = 0;
    const servers: TestServer[] = [];
    const tmuxProcesses = createTmuxProcessCounter(
      root,
      process.env.TMUX_IDE_TMUX_BIN ?? executable,
    );

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const get = (path: string) =>
      fetch(`${handle!.apiBaseUrl}${path}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
    const catalog = () => get("/api/resources/workspace-catalog?version=3");
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Whether the daemon still listens. */
    const runs = () =>
      new Promise<boolean>((resolve) => {
        const client = createConnection({ host: "127.0.0.1", port: handle!.port });
        client.once("connect", () => resolve(true));
        client.once("error", () => resolve(false));
        client.once("close", () => resolve(false));
        client.once("connect", () => client.destroy());
      });
    /** Connects until the system refuses. */
    const fillQueue = async () => {
      for (let count = 0; count < 1_000; count += 1) {
        const client = createConnection({ path: socket });
        waiting.push(client);
        const connected = await new Promise<boolean>((resolve) => {
          client.once("connect", () => resolve(true));
          client.on("error", () => resolve(false));
        });
        if (!connected) return;
      }
      throw new Error("the server's queue has no end");
    };

    /** An app that uses the older event socket, once it has the first message. */
    const listen = async () => {
      const socket = new WebSocket(`${handle!.apiBaseUrl.replace(/^http/u, "ws")}/ws/events`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const frames: { type: string }[] = [];
      socket.on("message", (data) => frames.push(JSON.parse(String(data))));
      await new Promise((first, fail) => socket.once("message", first).once("error", fail));
      return { socket, frames };
    };

    /** Asks for a terminal of the session, as the terminal interface does. */
    const openTerminal = async () => {
      const requestId = randomUUID();
      const answer = await fetch(`${handle!.apiBaseUrl}${PANE_STREAM_ISSUE_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          Origin: "tmux-ide://app",
          "X-Tmux-Ide-Request-Id": requestId,
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:slow-tmux",
        },
        body: JSON.stringify({
          requestId,
          expectedDaemonInstanceId: handle!.instanceId,
          stream: {
            protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
            workspaceName: "work",
            panes: ["pane.one"],
            viewerMode: "read-only",
          },
        }),
      });
      return PaneStreamIssueResultSchemaZ.parse(await answer.json());
    };

    beforeAll(async () => {
      const env: Record<string, string | undefined> = {
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: socket,
        TMUX_IDE_TMUX_SOCKET_NAME: undefined,
        TMUX_IDE_SESSION: undefined,
        TMUX_IDE_TMUX_BIN: tmuxProcesses.executable,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
      );
      tmux("new-session", "-d", "-s", "work", "-c", root, "exec sleep 300");
      tmux("set-option", "-p", "-t", "=work:", "@tmux_ide_pane_id", "pane.one");
      serverPid = Number(tmux("display-message", "-p", "#{pid}"));
      servers.push(testServer(serverPid));
      handle = await startEmbeddedDaemon({
        sessionName: "work",
        localBypassToken: ownerToken,
        silent: true,
      });
    }, 30_000);

    afterAll(async () => {
      if (serverPid) sendSignal(serverPid, "SIGCONT");
      for (const client of waiting) client.destroy();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      for (const server of servers) await endTestServer(server);
      // One that came in its place.
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("keeps running and never lists no sessions", async () => {
      expect((await catalog()).status).toBe(200);
      sendSignal(serverPid, "SIGSTOP");
      try {
        // The check of the session may start late, and gives tmux 5 s.
        await pause(14_000);
        await fillQueue();
        const refused = await catalog();
        expect([refused.status, await refused.json()]).toMatchObject([
          503,
          { code: "tmux-unavailable" },
        ]);
        for (const path of ["/api/sessions", "/api/project/work", "/api/project/work/panes"])
          expect([path, (await get(path)).status]).toEqual([path, 503]);
        // Long enough for a whole check of the session that is refused, too.
        await pause(8_000);
      } finally {
        sendSignal(serverPid, "SIGCONT");
        for (const client of waiting) client.destroy();
      }
      await vi.waitFor(
        async () => {
          const { liveSessions } = (await (await catalog()).json()) as {
            liveSessions: { sessionName: string }[];
          };
          expect(liveSessions.map(({ sessionName }) => sessionName)).toEqual(["work"]);
        },
        { timeout: 15_000, interval: 200 },
      );
      // A daemon that began to stop needs tmux for it, so it ends only now.
      await pause(6_000);
      expect(await runs()).toBe(true);
    });

    it("answers other clients while one waits for tmux (#1238)", async () => {
      // Every request here may wait for tmux, but may not hold up another client.
      const waitsForTmux = [
        "/api/resources/workspace-catalog?version=2",
        "/api/resources/workspace-catalog?version=3",
        "/api/sessions",
        "/api/project/work",
        "/api/project/work/panes",
      ];
      const needsNoTmux = ["/health", "/api/workspaces", "/api/v1/tmux-servers"];
      const sockets = await Promise.all(
        [0, 1].map(async () => {
          const socket = new WebSocket(
            `${handle!.apiBaseUrl.replace(/^http/u, "ws")}/ws/events?mode=semantic`,
            { headers: { Authorization: `Bearer ${ownerToken}` } },
          );
          await new Promise((open, fail) => socket.once("open", open).once("error", fail));
          return socket;
        }),
      );
      const othersWhile = async (first: Promise<unknown>) => {
        const waited: number[] = [];
        let busy = true;
        const done = first.finally(() => (busy = false));
        while (busy) {
          for (const path of needsNoTmux) {
            const asked = performance.now();
            expect([path, (await get(path)).status]).toEqual([path, 200]);
            waited.push(performance.now() - asked);
          }
          await pause(20);
        }
        await done;
        return waited.sort((a, b) => a - b);
      };
      const ask = () =>
        Promise.all(
          waitsForTmux.map(async (path) => {
            const answer = await get(path);
            expect([path, answer.status, await answer.json()]).toMatchObject([
              path,
              503,
              { code: "tmux-unavailable" },
            ]);
          }),
        );
      // How long the longest wait is on this machine now, while tmux does answer.
      const healthy = await othersWhile(Promise.all([catalog(), pause(3_000)]));
      const before = await listen();
      expect(before.frames[0]).toMatchObject({ type: "hello", sessions: [{ name: "work" }] });
      const late: Awaited<ReturnType<typeof listen>>[] = [];
      // The first message comes within the 1.5 s that the clients in use give it.
      const greeted = async () => {
        const asked = performance.now();
        const socket = await listen();
        late.push(socket);
        expect(performance.now() - asked).toBeLessThan(1_500);
        expect(socket.frames[0]).toMatchObject({ type: "hello", sessions: [] });
      };
      const limit = Math.min(900, Math.max(300, 5 * healthy.at(-1)!));
      sendSignal(serverPid, "SIGSTOP");
      try {
        const room = await othersWhile(
          Promise.all([
            ask(),
            greeted(),
            openTerminal().then((terminal) => expect(terminal.status).toBe("error")),
          ]),
        );
        await fillQueue();
        const full = await othersWhile(Promise.all([ask(), greeted()]));
        for (const waited of [room, full]) {
          expect(waited.length).toBeGreaterThan(0);
          // The longest one: 5 to 25 ms, once 105. A blocking read takes 1 s or more.
          expect(waited.at(-1)).toBeLessThan(limit);
        }
      } finally {
        sendSignal(serverPid, "SIGCONT");
        for (const client of waiting) client.destroy();
        for (const socket of sockets) socket.terminate();
      }
      await vi.waitFor(async () => expect((await catalog()).status).toBe(200), { timeout: 15_000 });
      for (const { frames } of late)
        await vi.waitFor(() => expect(frames).toContainEqual({ type: "sessions.changed" }), {
          timeout: 15_000,
        });
      for (const { socket } of [before, ...late]) socket.terminate();
      const { liveSessions } = (await (await catalog()).json()) as {
        liveSessions: { sessionName: string }[];
      };
      expect(liveSessions.map(({ sessionName }) => sessionName)).toEqual(["work"]);
      await vi.waitFor(async () => expect((await openTerminal()).status).toBe("issued"), {
        timeout: 15_000,
      });
      expect(Number(tmux("display-message", "-p", "#{pid}"))).toBe(serverPid);
    });

    it("asks tmux once for everybody who waits", async () => {
      // Each matches only its own question. Another read of the daemon asks for
      // the same as the first and more, so there the end of the line counts.
      for (const [path, question] of [
        [
          "/api/resources/workspace-catalog?version=3",
          / list-panes -a -F #\{pid\}\t#\{session_id\}\t#\{session_created\}\t#\{session_name\}$/u,
        ],
        ["/api/sessions", /#\{qa:session_name\}.{1,8}#\{window_active\}/u],
      ] as const) {
        let arrived = 0;
        const onRequest = (message: unknown) => {
          if ((message as { request: IncomingMessage }).request.url === path) arrived += 1;
        };
        const { processes } = await tmuxProcesses.during(async () => {
          subscribe("http.server.request.start", onRequest);
          // Frozen until all ten wait, so that it doesn't matter how fast tmux or this machine is.
          sendSignal(serverPid, "SIGSTOP");
          let answers: Promise<Response[]>;
          try {
            answers = Promise.all(Array.from({ length: 10 }, () => get(path)));
            await vi.waitFor(() => expect(arrived).toBe(10), { timeout: 3_000 });
            await pause(200);
          } finally {
            sendSignal(serverPid, "SIGCONT");
            unsubscribe("http.server.request.start", onRequest);
          }
          expect((await answers).map(({ status }) => status)).toEqual(Array(10).fill(200));
        });
        const reads = processes.filter((line) => question.test(line)).length;
        // The first question starts one, and the nine that come during it share the next.
        expect([path, reads]).toEqual([path, 2]);
      }
    });

    it("still stops once the session has really ended", async () => {
      tmux("kill-server");
      serverPid = 0;
      await vi.waitFor(async () => expect(await runs()).toBe(false), { timeout: 10_000 });
    });

    it("never lists no sessions while another server has the socket", async () => {
      tmux("new-session", "-d", "-s", "one", "-c", root, "exec sleep 300");
      await handle!.stop({ gracefulMs: 100 });
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      expect((await catalog()).status).toBe(200);
      tmux("kill-server");
      await vi.waitFor(() => tmux("new-session", "-d", "-s", "two", "exec sleep 300"), {
        timeout: 10_000,
      });
      for (const until = Date.now() + 4_000; Date.now() < until; await pause(100)) {
        const answer = await catalog();
        const body = (await answer.json()) as { liveSessions?: unknown[] };
        expect([answer.status, body.liveSessions?.length ?? null]).not.toEqual([200, 0]);
      }
    });

    // On Linux a full queue lets the next client wait for good, where macOS refuses it.
    it.each([
      ["room", async () => {}],
      ["no room", fillQueue],
    ])("stops without a wait for each question to tmux, whose queue has %s", async (_, fill) => {
      await handle!.stop({ gracefulMs: 100 });
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      serverPid = Number(tmux("display-message", "-p", "#{pid}"));
      servers.push(testServer(serverPid));
      const registry = getDefaultWorkspaceRegistry();
      if (!registry.has("asked"))
        registry.add({ name: "asked", sessionName: "two", projectDir: root });
      sendSignal(serverPid, "SIGSTOP");
      try {
        await fill();
        const asked = [
          "/api/sessions",
          "/api/sessions",
          "/api/resources/workspace-catalog?version=3",
        ];
        let answered = 0;
        const changes: [action: string, body: object][] = [
          ["workspace.open", { projectDir: root }],
          ["workspace.session.create", { displayName: "New", cwd: root }],
          ["workspace.pane.create", { workspaceName: "asked", kind: "terminal" }],
          ...[
            { kind: "new-session", displayName: "Agent", cwd: root },
            {
              ...{ kind: "existing-session", placement: "window", targetSemanticPaneId: null },
              ...{ fleetSessionId: fleetSessionIdForName("two"), inheritTargetCwd: false },
              cwd: root,
            },
          ].map((target): [string, object] => [
            "fleet.agent.provision",
            {
              ...{ command: "sleep 60", harness: "claude", displayTitle: "Agent", target },
              expectedCatalogRevision: "0".repeat(20),
            },
          ]),
        ];
        const { apiBaseUrl, instanceId } = handle;
        const answers = Promise.all([
          ...asked.map(async (path) => {
            expect([path, (await get(path)).status]).toEqual([path, 503]);
            answered = performance.now();
          }),
          ...changes.map(async ([action, body]) => {
            const answer = await fetch(`${apiBaseUrl}/api/v2/action/${action}`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${ownerToken}`,
                "Content-Type": "application/json",
                "X-Tmux-Ide-Operation-Id": randomUUID(),
                "X-Tmux-Ide-Expected-Daemon-Instance-Id": instanceId,
                "X-Tmux-Ide-Host-Client-Id": "embedded:slow-tmux",
              },
              body: JSON.stringify(body),
            });
            expect([action, await answer.json()]).toMatchObject([
              action,
              {
                ok: false,
                error: { code: "workspace_unavailable" },
              },
            ]);
            answered = performance.now();
          }),
        ]);
        await pause(300);
        const began = performance.now();
        await handle.stop({ gracefulMs: 100 });
        const stopped = performance.now();
        await answers;
        // At once, although tmux has 5 s for the first of them and 10 s for the last.
        expect(answered - began).toBeLessThan(2_000);
        // The daemon gives tmux 5 s to take back its hooks. It was 33 s: 5.5 s for each of six calls.
        expect(stopped - began).toBeLessThan(10_000);
      } finally {
        sendSignal(serverPid, "SIGCONT");
        for (const client of waiting) client.destroy();
      }
    });
  });
