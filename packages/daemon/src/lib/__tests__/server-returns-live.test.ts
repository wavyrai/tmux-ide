/**
 * A subscribed client hears of a new tmux server within about a second, also
 * when the last one ended a while ago (#1126). tmux leaves its socket file
 * behind, so the daemon goes on asking there, less and less often.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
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
  .sequential("a tmux server that comes back (#1126)", { timeout: 90_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-returns-");
    const own = ["-L", `returns-${randomUUID().slice(0, 8)}`];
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
        /** Runs `change`; how long until the event that it leads to, in ms. */
        hears: async (change: () => void) => {
          frames.length = 0;
          change();
          const started = performance.now();
          await seen(
            (frame) => frame.type === "resource.changed" && frame.resource === "fleet-catalog",
            40_000,
          );
          return performance.now() - started;
        },
        close: async () => {
          socket.close();
          await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED));
        },
      };
    };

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
      spawnSync(executable, [...own, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("is told within about a second, however long ago the last one ended", async () => {
      const client = await subscribe();
      await client.answered();
      await client.hears(() => (ownPid = session(own, "first")));
      for (const [name, gone] of [
        ["soon", 1_000],
        ["later", 20_000],
      ] as const) {
        await client.hears(() => tmux(own, "kill-server"));
        await vi.waitFor(() => expect(alive(ownPid)).toBe(false), { timeout: 5_000 });
        await new Promise((resolve) => setTimeout(resolve, gone));
        const told = await client.hears(() => (ownPid = session(own, name)));
        expect(told, `after ${gone} ms without a server`).toBeLessThan(1_500);
        // The new server is followed too, not only announced.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        await client.hears(() => session(own, `${name}-second`));
      }
      await client.close();
    });
  });
