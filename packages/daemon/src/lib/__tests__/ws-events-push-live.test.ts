/**
 * #979 end to end: a real embedded daemon over two scratch tmux servers (the
 * default one and a second registered one), with `/ws/events` clients that
 * ask for push frames and one that does not. Only public surfaces: the
 * upgrade, the tmux-servers routes and the event frames.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TmuxServerDescriptorSchemaZ,
  TmuxServersResourceSchemaZ,
  type TmuxServerDescriptor,
} from "@tmux-ide/contracts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { savedMachinesPath } from "../saved-machines.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

interface Client {
  readonly socket: WebSocket;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly frames: Array<Record<string, unknown>>;
  next(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
}

describe
  .skipIf(!executable)
  .sequential("/ws/events push over two tmux servers (#979)", { timeout: 15_000 }, () => {
    const root = mkdtempSync("/tmp/tmux-ide-push-");
    const tmux = executable ? realpathSync(executable) : "";
    const sockets = [join(root, "a.sock"), join(root, "b.sock")] as const;
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    const clients: WebSocket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let second: TmuxServerDescriptor & { state: "online" };
    const machine = {
      id: "8e2f6a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b",
      label: "Studio",
      sshTarget: "studio.local",
      enabled: true,
    };

    const run = (socket: string, args: string[]) =>
      execFileSync(tmux, ["-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();

    const open = async (query: string, authorized = true): Promise<Client> => {
      const frames: Array<Record<string, unknown>> = [];
      const waiters = new Set<() => void>();
      const socket = new WebSocket(`${handle!.wsUrl}?${query}`, {
        headers: authorized ? { Authorization: `Bearer ${ownerToken}` } : {},
      });
      clients.push(socket);
      socket.on("message", (data) => {
        frames.push(JSON.parse(String(data)) as Record<string, unknown>);
        for (const wake of [...waiters]) wake();
      });
      let headers: Record<string, string | string[] | undefined> = {};
      socket.once("upgrade", (response) => {
        headers = response.headers;
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });
      const next: Client["next"] = (predicate, timeoutMs = 6_000) =>
        new Promise((resolve, reject) => {
          let seen = 0;
          const check = () => {
            for (; seen < frames.length; seen++) {
              if (predicate(frames[seen]!)) {
                cleanup();
                resolve(frames[seen]!);
                return;
              }
            }
          };
          const timer = setTimeout(() => {
            cleanup();
            reject(
              new Error(
                `no matching frame in ${timeoutMs} ms; saw ${frames.map((frame) => String(frame.type)).join(", ")}`,
              ),
            );
          }, timeoutMs);
          const cleanup = () => {
            clearTimeout(timer);
            waiters.delete(check);
          };
          waiters.add(check);
          check();
        });
      return { socket, headers, frames, next };
    };

    const subscribeFleet = async (client: Client) => {
      client.socket.send(
        JSON.stringify({
          type: "subscribe",
          sessions: [],
          interests: [{ resource: "fleet-catalog", workspaceName: null }],
          legacyEvents: false,
          interestRevision: 1,
        }),
      );
      await client.next((frame) => frame.type === "resource.interests-ack");
    };

    beforeAll(async () => {
      const env: Record<string, string | undefined> = {
        TMUX: "",
        TMUX_IDE_RUNTIME_MODE: "test",
        TMUX_IDE_CLEANUP_TOKEN: randomUUID(),
        TMUX_IDE_HOME: root,
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_TMUX_SOCKET_PATH: sockets[0],
        TMUX_IDE_TMUX_SOCKET_NAME: undefined,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const socket of sockets) {
        run(socket, ["new-session", "-d", "-s", "same", "-n", "original", "exec sleep 300"]);
        run(socket, ["set-option", "-p", "-t", "same:0.0", "@tmux_ide_pane_id", "pane.same"]);
        run(socket, ["set-option", "-w", "-t", "same:0", "@tmux_ide_window_id", "window.same"]);
      }
      const machines = savedMachinesPath();
      mkdirSync(dirname(machines), { recursive: true });
      writeFileSync(machines, JSON.stringify({ version: 1, machines: [machine] }));
      const registry = new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => ["same"],
      });
      registry.add({
        name: "same",
        sessionName: "same",
        projectDir: root,
        persistence: "volatile",
      });
      _setDefaultWorkspaceRegistryForTests(registry);
      handle = await startEmbeddedDaemon({
        bindHostname: "127.0.0.1",
        authToken: null,
        localBypassToken: ownerToken,
        silent: true,
      });
      const request = (path: string, method = "GET", body?: unknown) =>
        fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers${path}`, {
          method,
          headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const registered = await request("", "POST", {
        label: "B",
        selector: { kind: "path", path: sockets[1] },
      });
      expect(registered.status).toBe(201);
      const parsed = TmuxServerDescriptorSchemaZ.parse(await registered.json());
      if (parsed.state !== "online") throw new Error("second server offline");
      second = parsed;
      const listed = TmuxServersResourceSchemaZ.parse(await (await request("")).json());
      expect(listed.servers).toHaveLength(2);
    }, 30_000);

    afterAll(async () => {
      for (const client of clients) client.terminate();
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      _setDefaultWorkspaceRegistryForTests(null);
      for (const socket of sockets)
        spawnSync(tmux, ["-S", socket, "kill-server"], {
          stdio: "ignore",
          env: { ...process.env, TMUX: "" },
        });
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("grants the known push tokens in the 101 header to an owner socket", async () => {
      const owner = await open("mode=semantic&push=catalog,agents,machines,bogus");
      expect(owner.headers["x-tmux-ide-push"]).toBe("catalog,agents,machines");
      const plain = await open("mode=semantic");
      expect(plain.headers["x-tmux-ide-push"]).toBeUndefined();
      owner.socket.close();
      plain.socket.close();
    });

    it("grants nothing to a socket without the owner credential", async () => {
      const stranger = await open("mode=semantic&push=catalog,agents,machines", false);
      expect(stranger.headers["x-tmux-ide-push"]).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        stranger.frames.filter((frame) =>
          ["fleet.catalog", "agents.changed", "machines.registry"].includes(String(frame.type)),
        ),
      ).toEqual([]);
      stranger.socket.close();
    });

    it("emits a fleet-catalog change when a session is added on the second server", async () => {
      const client = await open("mode=semantic");
      await subscribeFleet(client);
      const seen = client.frames.length;
      run(sockets[1], ["new-session", "-d", "-s", "extra", "exec sleep 300"]);
      try {
        await client.next(
          (frame) =>
            client.frames.indexOf(frame) >= seen &&
            frame.type === "resource.changed" &&
            frame.resource === "fleet-catalog",
        );
      } finally {
        run(sockets[1], ["kill-session", "-t", "extra"]);
      }
      client.socket.close();
    });

    it("pushes the whole catalog, with the new session, after that change", async () => {
      const client = await open("mode=semantic&push=catalog");
      await subscribeFleet(client);
      run(sockets[1], ["new-session", "-d", "-s", "pushed", "exec sleep 300"]);
      try {
        const frame = (await client.next(
          (candidate) =>
            candidate.type === "fleet.catalog" &&
            JSON.stringify(candidate.catalog).includes('"sessionName":"pushed"'),
        )) as {
          readStart: number;
          catalog: {
            servers: unknown[];
            sessions: Array<{
              server: { serverId: string };
              sessions: Array<{ sessionName: string }>;
            }>;
          };
        };
        expect(frame.catalog.servers).toHaveLength(2);
        const group = frame.catalog.sessions.find(
          (entry) => entry.server.serverId === second.serverId,
        );
        expect(group?.sessions.map((row) => row.sessionName).sort()).toEqual(["pushed", "same"]);
        expect(typeof frame.readStart).toBe("number");
      } finally {
        run(sockets[1], ["kill-session", "-t", "pushed"]);
      }
      client.socket.close();
    });

    it("pushes agents.changed for a flip on the second server and masks its catalog change", async () => {
      const client = await open("mode=semantic&push=agents");
      await subscribeFleet(client);
      // Let the earlier tests' session changes reach the observers first.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const seen = client.frames.length;
      run(sockets[1], [
        "set-option",
        "-p",
        "-t",
        "same:0.0",
        "@agent_state",
        `working:${Math.floor(Date.now() / 1000)}`,
      ]);
      const frame = (await client.next(
        (candidate) =>
          candidate.type === "agents.changed" &&
          (candidate.server as { serverId: string }).serverId === second.serverId,
      )) as { workspaceName: string; observation: { agents: Array<{ activity: string }> } | null };
      expect(frame.workspaceName).toBe("same");
      expect(frame.observation?.agents).toEqual([expect.objectContaining({ activity: "running" })]);
      const later = client.frames.slice(seen);
      expect(
        later.some(
          (entry) => entry.type === "resource.changed" && entry.resource === "fleet-catalog",
        ),
      ).toBe(false);
      expect(later.some((entry) => entry.type === "resource.observed")).toBe(true);
      client.socket.close();
    });

    it("sends machines.registry after hello and on a change, only to a granted socket", async () => {
      const client = await open("mode=semantic&push=machines");
      const first = await client.next((frame) => frame.type === "machines.registry");
      expect(client.frames[0]?.type).toBe("hello");
      expect(first.registry).toEqual({ version: 1, machines: [machine] });
      writeFileSync(
        savedMachinesPath(),
        JSON.stringify({ version: 1, machines: [{ ...machine, label: "Workshop" }] }),
      );
      const changed = await client.next(
        (frame) =>
          frame.type === "machines.registry" && JSON.stringify(frame.registry).includes("Workshop"),
      );
      expect(changed.revision).not.toBe(first.revision);
      const plain = await open("mode=semantic&push=catalog");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(plain.frames.some((frame) => frame.type === "machines.registry")).toBe(false);
      client.socket.close();
      plain.socket.close();
    });

    const api = (path: string, method = "GET", body?: unknown) =>
      fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers${path}`, {
        method,
        headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it("pushes session changes from a server registered after the subscription", async () => {
      const client = await open("mode=semantic");
      await subscribeFleet(client);
      const third = join(root, "c.sock");
      run(third, ["new-session", "-d", "-s", "same", "-n", "original", "exec sleep 300"]);
      try {
        const registered = await api("", "POST", {
          label: "C",
          selector: { kind: "path", path: third },
        });
        expect(registered.status).toBe(201);
        await settle(1500);
        const seen = client.frames.length;
        run(third, ["new-session", "-d", "-s", "late", "exec sleep 300"]);
        await client.next(
          (frame) =>
            client.frames.indexOf(frame) >= seen &&
            frame.type === "resource.changed" &&
            frame.resource === "fleet-catalog",
        );
      } finally {
        spawnSync(tmux, ["-S", third, "kill-server"], {
          stdio: "ignore",
          env: { ...process.env, TMUX: "" },
        });
      }
      client.socket.close();
    }, 20_000);

    it("pushes session changes from a second server replaced with a new generation", async () => {
      const client = await open("mode=semantic");
      await subscribeFleet(client);
      spawnSync(tmux, ["-S", sockets[1], "kill-server"], {
        stdio: "ignore",
        env: { ...process.env, TMUX: "" },
      });
      await settle(300);
      run(sockets[1], ["new-session", "-d", "-s", "same", "-n", "original", "exec sleep 300"]);
      let generation: string | null = null;
      for (let i = 0; i < 40; i++) {
        const listed = (await (await api("")).json()) as {
          servers: Array<{ serverId: string; state: string; generation: string | null }>;
        };
        const b = listed.servers.find((s) => s.serverId === second.serverId);
        if (b?.state === "online" && b.generation !== second.generation) {
          generation = b.generation;
          break;
        }
        await settle(250);
      }
      expect(generation).not.toBeNull();
      await settle(1500);
      const seen = client.frames.length;
      run(sockets[1], ["new-session", "-d", "-s", "after", "exec sleep 300"]);
      await client.next(
        (frame) =>
          client.frames.indexOf(frame) >= seen &&
          frame.type === "resource.changed" &&
          frame.resource === "fleet-catalog",
      );
      client.socket.close();
    }, 30_000);
  });
