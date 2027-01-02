/**
 * An events client gets its answer whether or not a tmux server runs (#1085).
 * "No server" is only what is proven: a frozen one is still waited for.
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
  .sequential("events without a tmux server (#1085)", { timeout: 40_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-events-none-");
    const own = ["-L", `events-${randomUUID().slice(0, 8)}`];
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

    it("answers within a second with no server, and tells of the first session", async () => {
      const client = await subscribe();
      await client.answered();
      await client.hears(() => (ownPid = session(own, "first")));
      await client.close();
    });

    it("waits for a frozen server instead of calling it gone", async () => {
      // The daemon knows its server once a client had an answer from it.
      const before = await subscribe();
      await before.answered(3_000);
      await before.close();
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
    });

    it("answers when its own server ended and another one still runs", async () => {
      session(other, "elsewhere");
      const registered = await fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Other", selector: { kind: "path", path: other[1] } }),
      });
      expect(registered.status).toBe(201);
      tmux(own, "kill-server");
      await vi.waitFor(() => expect(alive(ownPid)).toBe(false), { timeout: 5_000 });
      const client = await subscribe();
      await client.answered();
      await client.hears(() => session(other, "elsewhere-too"));
      await client.close();
    });

    it("answers and tells of sessions after its own server came back", async () => {
      const client = await subscribe();
      await client.answered();
      await client.hears(() => (ownPid = session(own, "again")));
      await client.close();
      const next = await subscribe();
      await next.answered();
      await next.close();
    });

    it("knows that a server it started with is gone before any client asked", async () => {
      await handle!.stop({ gracefulMs: 100 });
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      tmux(own, "kill-server");
      await vi.waitFor(() => expect(alive(ownPid)).toBe(false), { timeout: 5_000 });
      ownPid = session(own, "replaced");
      const client = await subscribe();
      await client.answered();
      await client.close();
    });
  });
