/**
 * An events client gets its answer after the socket file of a running tmux
 * server was deleted and made again (#1125): the event reader follows the
 * daemon's owner of that server, as session creation and the chats do.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { onFleetFactsReadRequested } from "../../command-center/fleet-facts-trigger.ts";
import { tmuxServerProcesses } from "../tmux-server-process.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
// The run's tmux guard keeps named sockets in its own directory, so that is
// where the daemon has to look for this one (it looks in /tmp/tmux-<uid>).
const socketPathOf = vi.hoisted(() => ({ value: (_name: string): string => "" }));
socketPathOf.value = (name) => join(dirname(executable), `tmux-${process.getuid!()}`, name);
vi.mock("../tmux-server-registration.ts", async (original) => {
  const real = await original<typeof import("../tmux-server-registration.ts")>();
  const path = (selector: Parameters<typeof real.tmuxSelectorSocketPath>[0]) =>
    selector.kind === "path" ? selector.path : socketPathOf.value(selector.name);
  return {
    ...real,
    tmuxSelectorSocketPath: path,
    tmuxServerSocketPresent: (selector: Parameters<typeof path>[0]) =>
      real.tmuxServerSocketPresent({ kind: "path", path: path(selector) }),
  };
});

type Frame = Record<string, unknown>;

describe
  .skipIf(!executable)
  .sequential("events after the socket file was made again (#1125)", { timeout: 60_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-events-again-");
    const own = ["-L", `again-${randomUUID().slice(0, 8)}`];
    const other = ["-S", join(root, "other.sock")];
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    const clients: WebSocket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let ownPid = 0;

    const tmux = (server: string[], ...args: string[]) =>
      execFileSync(executable, [...server, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const session = (server: string[], name: string) => {
      tmux(server, "new-session", "-d", "-s", name, "-c", root, "exec sleep 300");
      return Number(tmux(server, "display-message", "-p", "#{pid}"));
    };
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    /** A client that subscribes as the Mac app does. */
    const subscribe = async () => {
      const frames: Frame[] = [];
      const socket = new WebSocket(`${handle!.wsUrl}?mode=semantic`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      clients.push(socket);
      socket.on("message", (data) => frames.push(JSON.parse(String(data)) as Frame));
      const seen = (what: (frame: Frame) => boolean, timeout: number) =>
        vi.waitFor(() => expect(frames.find(what)).toBeDefined(), { timeout, interval: 10 });
      await seen((frame) => frame.type === "hello", 5_000);
      socket.send(
        JSON.stringify({
          type: "subscribe",
          sessions: [],
          interests: ["workspace-catalog", "fleet-catalog"].map((resource) => ({
            resource,
            workspaceName: null,
          })),
          legacyEvents: false,
          interestRevision: 1,
          afterSequence: 0,
        }),
      );
      const answer = () => frames.find((frame) => frame.type === "resource.interests-ack");
      return {
        answer,
        answered: async (timeout = 1_000) => {
          await seen((frame) => frame.type === "resource.interests-ack", timeout);
          expect(answer()).toMatchObject({ unavailableInterests: [] });
        },
        /** Runs `change` and waits for the event that it leads to. */
        hears: async (change: () => void) => {
          frames.length = 0;
          change();
          await seen(
            (frame) => frame.type === "resource.changed" && frame.resource === "fleet-catalog",
            8_000,
          );
        },
        close: async () => {
          socket.close();
          await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED));
        },
      };
    };

    /** tmux makes its socket file again; the server and its panes stay. */
    const remove = () => unlinkSync(socketPathOf.value(own[1]!));
    const remake = async () => {
      sendSignal(ownPid, "SIGUSR1");
      await vi.waitFor(() => expect(existsSync(socketPathOf.value(own[1]!))).toBe(true));
      expect(Number(tmux(own, "display-message", "-p", "#{pid}"))).toBe(ownPid);
    };
    const create = async (displayName: string) => {
      const operation = randomUUID();
      const response = await fetch(`${handle!.apiBaseUrl}/api/v2/action/workspace.session.create`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": operation,
          "X-Tmux-Ide-Host-Client-Id": `test:${operation}`,
        },
        body: JSON.stringify({
          displayName,
          includeLiveSessionId: true,
          expectedDaemonInstanceId: handle!.instanceId,
        }),
      });
      return (await response.json()) as { ok: boolean };
    };

    const isOther = vi.spyOn(tmuxServerProcesses, "isOther");

    beforeAll(async () => {
      const env: Record<string, string | undefined> = {
        TMUX: undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: undefined,
        TMUX_IDE_TMUX_SOCKET_NAME: own[1],
        TMUX_IDE_SESSION: undefined,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      _setDefaultWorkspaceRegistryForTests(
        new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
      );
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
    }, 30_000);

    afterAll(async () => {
      if (ownPid && alive(ownPid)) sendSignal(ownPid, "SIGCONT");
      for (const client of clients) client.terminate();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      for (const server of [own, other])
        spawnSync(executable, [...server, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("answers a client that connects after, and tells of later sessions", async () => {
      const before = await subscribe();
      await before.answered();
      await before.hears(() => (ownPid = session(own, "first")));
      await before.close();
      // The daemon has its own owner for the server by now.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      remove();
      await remake();
      const after = await subscribe();
      await after.answered(5_000);
      await after.hears(() => session(own, "after"));
      await after.close();
      const next = await subscribe();
      await next.answered();
      await next.close();
    });

    it("answers a client that connected while there was no file", async () => {
      remove();
      const client = await subscribe();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      // The server still runs, so this is no "no sessions".
      expect(client.answer()).toBeUndefined();
      const asked = vi.fn();
      const ignore = onFleetFactsReadRequested(asked);
      await remake();
      await client.answered(5_000);
      ignore();
      // The new owner has it read at once, however rarely it was reading by then.
      expect(asked).toHaveBeenCalledWith("now");
      await client.hears(() => session(own, "during"));
      await client.close();
    });

    it("goes on telling a client that was connected before", async () => {
      const client = await subscribe();
      await client.answered();
      remove();
      await remake();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await client.hears(() => session(own, "before"));
      const second = await subscribe();
      await second.answered();
      await second.close();
      await client.close();
    });

    it("creates a session at once after the file is back, on the same server", async () => {
      remove();
      await remake();
      expect(await create("Created")).toMatchObject({ ok: true });
      expect(tmux(own, "list-sessions", "-F", "#{pid} #{session_name}")).toMatch(
        new RegExp(`^${ownPid} created`, "mu"),
      );
    });

    it("still waits for a frozen server, and answers once it goes on", async () => {
      sendSignal(ownPid, "SIGSTOP");
      const client = await subscribe();
      try {
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        expect(client.answer()).toBeUndefined();
      } finally {
        sendSignal(ownPid, "SIGCONT");
      }
      await client.answered(15_000);
      await client.close();
      // The daemon knows since when this process runs, and that it is still the server.
      const startTime = tmux(own, "display-message", "-p", "#{start_time}");
      expect(await tmuxServerProcesses.isOther({ pid: String(ownPid), startTime })).toBe(false);
    });

    it("answers when another process has the number of its server (#1124)", async () => {
      // The number can't be given away here: a stopped server that the check calls another process.
      isOther.mockImplementation(async ({ pid }) => (pid === String(ownPid) ? true : null));
      sendSignal(ownPid, "SIGSTOP");
      try {
        const client = await subscribe();
        // The first read still waits for its own time limit.
        await client.answered(7_000);
        await client.close();
      } finally {
        isOther.mockRestore();
        sendSignal(ownPid, "SIGCONT");
      }
    });

    it("answers at once when its server ended", async () => {
      tmux(own, "kill-server");
      await vi.waitFor(() => expect(alive(ownPid)).toBe(false), { timeout: 5_000 });
      const empty = await subscribe();
      await empty.answered();
      await empty.close();
    });

    it("follows the server that the daemon started with, next to another one", async () => {
      ownPid = session(own, "again");
      session(other, "elsewhere");
      await handle!.stop({ gracefulMs: 100 });
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      const registered = await fetch(`${handle.apiBaseUrl}/api/v1/tmux-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Other", selector: { kind: "path", path: other[1] } }),
      });
      expect(registered.status).toBe(201);
      const before = await subscribe();
      await before.answered(3_000);
      await before.close();
      remove();
      await remake();
      const client = await subscribe();
      await client.answered(5_000);
      await client.hears(() => session(own, "later"));
      await client.close();
    });
  });
