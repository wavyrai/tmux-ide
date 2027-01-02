/**
 * The daemon starts when its tmux isn't there or doesn't answer (#1091, #1257).
 * It says which of the two it is, starts no second server, and takes the server
 * in once that answers. A client that was connected gets the list by itself.
 */
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import {
  TERMINAL_ATTACHMENT_ISSUE_PATH,
  TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
} from "@tmux-ide/contracts";
import {
  GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT,
  groupedTmuxViewSessionName,
} from "../../terminal/attachments/grouped-tmux.ts";
import { startEmbeddedDaemon } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { endTestServer, testServer, type TestServer } from "../../../test-support/end-server.ts";
import { sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

/** Where this test's named sockets are: the daemon itself looks in the user's folder. */
const named = vi.hoisted(() => ({ folder: "" }));
vi.mock("../tmux-server-registration.ts", async (original) => {
  const real = await original<typeof import("../tmux-server-registration.ts")>();
  type Selector = Parameters<typeof real.tmuxSelectorSocketPath>[0];
  const at = (selector: Selector): Selector =>
    selector.kind === "path" ? selector : { kind: "path", path: join(named.folder, selector.name) };
  return {
    ...real,
    tmuxSelectorSocketPath: (selector: Selector) => real.tmuxSelectorSocketPath(at(selector)),
    tmuxServerSocketPresent: (selector: Selector) => real.tmuxServerSocketPresent(at(selector)),
  };
});

type Kind = "name" | "path";
type Row = { state: string; reason?: string; serverId: string; generation: string | null };

describe.skipIf(!executable).sequential("a start without tmux", { timeout: 90_000 }, () => {
  /** A machine of its own: home, sockets, and a `tmux` that writes down each call. */
  function machine(kind: Kind, word = "") {
    const root = mkdtempSync(`/tmp/tmux-late-${word}`);
    const folder = join(root, `tmux-${process.getuid!()}`);
    const project = join(root, "project");
    for (const path of [folder, project]) mkdirSync(path, { mode: 0o700 });
    named.folder = folder;
    const socket = join(folder, "own");
    const calls = join(root, "calls");
    writeFileSync(calls, "");
    const program = join(root, "tmux");
    // `slow` makes each call take 1.5 s, `freeze` stops the server at the view cleanup;
    // with `thaw` it does so once, and the next question which server it is wakes it.
    writeFileSync(
      program,
      `#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in *"/tmp/tmux-$(id -u)/"*) [ -z "\${1##*${root}*}\${2##*${root}*}" ] || exit 97;; esac
export HOME='${root}' TMUX_TMPDIR='${root}'
[ "$1" != -V ] && [ -f '${root}/slow' ] && sleep 1.5
case "$*" in *tmux-ide-view-field*) [ -f '${root}/freeze' ] && kill -STOP "$(cat '${root}/freeze')" && [ -f '${root}/thaw' ] && rm '${root}/freeze';; esac
case "$*" in *'|#{pid}|#{start_time}') [ -f '${root}/thaw' ] && kill -CONT "$(cat '${root}/thaw')";; esac
exec '${executable}' "$@"
`,
      { mode: 0o755 },
    );
    const env: Record<string, string | undefined> = {
      HOME: root,
      TMUX: undefined,
      TMUX_IDE_HOME: join(root, "home"),
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: kind === "path" ? socket : undefined,
      TMUX_IDE_TMUX_SOCKET_NAME: kind === "name" ? "own" : undefined,
      TMUX_IDE_TMUX_BIN: program,
      TMUX_IDE_SESSION: undefined,
    };
    const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
    const apply = (entries: readonly (readonly [string, string | undefined])[]) => {
      for (const [key, value] of entries)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    };
    apply(Object.entries(env));
    const registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({ name: "kept", sessionName: "kept", projectDir: project });
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] }),
    );
    const tmuxAt = (path: string, ...args: string[]) =>
      spawnSync(executable, ["-S", path, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        env: { ...process.env, TMUX: "", TMUX_TMPDIR: root },
      }).stdout.trimEnd();
    const tmux = (...args: string[]) => tmuxAt(socket, ...args);
    const servers: TestServer[] = [];
    const waiting: Socket[] = [];
    let handle: Awaited<ReturnType<typeof startEmbeddedDaemon>> | null = null;
    onTestFinished(async () => {
      for (const client of waiting) client.destroy();
      for (const { pid } of servers)
        try {
          sendSignal(pid, "SIGCONT");
        } catch {
          // It ended.
        }
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      for (const server of servers) await endTestServer(server);
      // One that the daemon started.
      tmux("kill-server");
      _setDefaultWorkspaceRegistryForTests(null);
      apply(saved);
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    const authorization = { Authorization: `Bearer ${root}` };
    const list = async (query = "") => {
      const response = await fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers${query}`, {
        headers: authorization,
      });
      return ((await response.json()) as { servers: Row[] }).servers;
    };
    return {
      root,
      project,
      socket,
      tmux,
      tmuxAt,
      list,
      calls: () => readFileSync(calls, "utf8").trim().split("\n"),
      startServer(session: string, path = socket) {
        tmuxAt(path, "new-session", "-d", "-s", session, "exec sleep 300");
        const pid = Number(tmuxAt(path, "display-message", "-p", "#{pid}"));
        expect(pid).toBeGreaterThan(1);
        servers.push(testServer(pid));
        return pid;
      },
      async leaveFile() {
        sendSignal(this.startServer("crashed"), "SIGKILL");
        await vi.waitFor(() => expect(tmux("list-sessions")).toBe(""));
        expect(statSync(socket).isSocket()).toBe(true);
      },
      /** Connects until the system refuses, as it does for a server that is gone. */
      async fillQueue() {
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
      },
      wake(pid: number) {
        sendSignal(pid, "SIGCONT");
        for (const client of waiting) client.destroy();
      },
      async start(limitMs: number, options: { sessionName?: string } = {}) {
        const began = performance.now();
        handle = await startEmbeddedDaemon({ localBypassToken: root, silent: true, ...options });
        expect(performance.now() - began).toBeLessThan(limitMs);
        // As the background service does; nothing here may restart the daemon.
        const timer = setInterval(() => {
          void handle?.tmuxAuthorityReplaced?.().then((replaced) => replacements.push(replaced));
        }, 1_000);
        onTestFinished(() => clearInterval(timer));
        return handle;
      },
      /** What the daemon itself says of its tmux, whatever a command makes of that. */
      async proves(): Promise<string | null> {
        const response = await fetch(`${handle!.apiBaseUrl}/identity?tmuxServerProof=1`, {
          headers: authorization,
        });
        expect(response.ok).toBe(true);
        const { tmuxServerProof } = (await response.json()) as {
          tmuxServerProof?: { kind: string } | null;
        };
        return tmuxServerProof?.kind ?? null;
      },
      /** What a command does first: it joins the daemon, or says why not. `inside` is the server it runs in. */
      join(inside?: { pid: number; socket?: string }) {
        const client = `
          const { ensureCanonicalDaemon } = await import(process.argv[1]);
          await ensureCanonicalDaemon({ entryPath: "/nonexistent", cwd: "/" }).then(
            ({ candidate }) => console.log("joined " + candidate.instanceId),
            (error) => console.log(error.message),
          );
          process.exit(0);`;
        const bootstrap = new URL("../canonical-daemon-bootstrap.ts", import.meta.url).href;
        const env = { ...process.env };
        if (inside) {
          delete env.TMUX_IDE_TMUX_SOCKET_PATH;
          delete env.TMUX_IDE_TMUX_SOCKET_NAME;
          env.TMUX = `${inside.socket ?? socket},${inside.pid},0`;
        }
        return new Promise<string>((resolve, reject) => {
          execFile(
            process.execPath,
            [
              "--import",
              import.meta.resolve("tsx"),
              "--input-type=module",
              "-e",
              client,
              bootstrap,
            ],
            { encoding: "utf8", env, timeout: 30_000 },
            (error, stdout, stderr) =>
              error ? reject(new Error(stderr, { cause: error })) : resolve(stdout.trim()),
          );
        });
      },
      async create() {
        const response = await fetch(
          `${handle!.apiBaseUrl}/api/v2/action/workspace.session.create`,
          {
            method: "POST",
            headers: {
              ...authorization,
              "Content-Type": "application/json",
              "X-Tmux-Ide-Operation-Id": randomUUID(),
              "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
              "X-Tmux-Ide-Host-Client-Id": "embedded:late-tmux",
            },
            body: JSON.stringify({ displayName: "Made", cwd: project }),
          },
        );
        const answer = (await response.json()) as { ok: boolean; error?: { message: string } };
        const names = answer.ok ? tmux("list-sessions", "-F", "#{session_name}").split("\n") : [];
        return {
          ...answer,
          made: names.find((name) => name !== "work" && !name.startsWith("_")) ?? "",
        };
      },
      /** What an open app has: the lists that the daemon pushes, and nothing it asks for. */
      async openApp() {
        const lists: string[] = [];
        const socket = new WebSocket(`${handle!.wsUrl}?mode=semantic&push=catalog`, {
          headers: authorization,
        });
        onTestFinished(() => socket.terminate());
        socket.on("message", (data) => {
          const text = String(data);
          if ((JSON.parse(text) as { type: string }).type === "fleet.catalog") lists.push(text);
        });
        await new Promise((resolve) => socket.once("open", resolve));
        socket.send(
          JSON.stringify({
            type: "subscribe",
            sessions: [],
            interests: [{ resource: "fleet-catalog", workspaceName: null }],
            legacyEvents: false,
            interestRevision: 1,
          }),
        );
        // The daemon confirms this only once tmux answered, so there is nothing to wait for.
        return {
          shows: (session: string) =>
            vi.waitFor(
              () => expect(lists.at(-1) ?? "").toMatch(new RegExp(`"sessionName":"${session}"`)),
              { timeout: 15_000, interval: 50 },
            ),
        };
      },
    };
  }
  const replacements: boolean[] = [];
  const kinds = ["name", "path"] as const;

  // Without -u and a locale, tmux writes that letter as "_", and no such file is there.
  it.each(["a locale", "no locale"])(
    "knows a server whose socket has an accent in its path, with %s",
    async (locale) => {
      for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) vi.stubEnv(name, undefined);
      if (locale === "a locale") vi.stubEnv("LC_ALL", "en_US.UTF-8");
      onTestFinished(() => void vi.unstubAllEnvs());
      const own = machine("path", "w\u00f6rk-");
      own.startServer("work");
      await own.start(5_000);
      await vi.waitFor(async () => expect((await own.list())[0]!.state).toBe("online"), {
        timeout: 5_000,
      });
      expect(await own.proves()).toBe("live");
      expect((await own.create()).error).toBeUndefined();
    },
  );

  describe.each(kinds)("with a socket %s", (kind) => {
    it.each(["no file", "a file that a crash left"])(
      "starts with %s, and takes in a tmux that starts later or again",
      async (file) => {
        const own = machine(kind);
        if (file !== "no file") await own.leaveFile();
        await own.start(5_000);
        expect(await own.list("?reasons=1")).toEqual([
          expect.objectContaining({ state: "offline", reason: "no-server" }),
        ]);
        // Only for a client that asks: an older one refuses the field.
        for (const query of ["", "?reasons=0", "?reasons=true"])
          expect((await own.list(query))[0]).not.toHaveProperty("reason");
        const app = await own.openApp();
        own.startServer("later");
        await app.shows("later");
        // It ends, and another one starts.
        own.tmux("kill-server");
        await vi.waitFor(async () => expect((await own.list())[0]!.state).toBe("offline"), {
          timeout: 10_000,
        });
        own.startServer("again");
        await app.shows("again");
        expect(replacements).not.toContain(true);
        const saved = JSON.parse(readFileSync(join(own.root, "registry/workspaces.json"), "utf8"));
        expect(JSON.stringify(saved)).toContain('"kept"');
      },
    );

    it.each([
      ["no file", false],
      ["a file that a crash left", true],
    ])("starts the first server with a new session, with %s", async (_, crashed) => {
      const own = machine(kind);
      if (crashed) await own.leaveFile();
      await own.start(5_000);
      const app = await own.openApp();
      const { made, error } = await own.create();
      expect(error).toBeUndefined();
      await app.shows(made);
      const starting = own
        .calls()
        .filter((call) => /new-session/u.test(call) && !/ -N /u.test(call));
      expect(starting).toHaveLength(1);
    });

    it.each(["room in its queue", "a full queue"])(
      "starts beside a frozen tmux with %s, and takes it in when that wakes",
      async (queue) => {
        const own = machine(kind);
        const pid = own.startServer("work");
        const id = randomUUID();
        const view = groupedTmuxViewSessionName(id, 0);
        own.tmux("new-session", "-d", "-s", view, "exec sleep 300");
        own.tmux("set-environment", "-t", view, GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT, `v1:${id}:0`);
        sendSignal(pid, "SIGSTOP");
        if (queue === "a full queue") await own.fillQueue();
        await own.start(6_000);
        // One question, and none about sessions or panes after it (#1257).
        expect(own.calls().filter((call) => /list-sessions|list-panes/u.test(call))).toEqual([]);
        expect(await own.list("?reasons=1")).toEqual([
          expect.objectContaining({ state: "offline", reason: "not-answering" }),
        ]);
        // The daemon knows no server at all here, and must still start none (#1241).
        const refused = await own.create();
        expect(refused.ok).toBe(false);
        expect(refused.error!.message).toMatch(/^tmux does not answer, so nothing was started/u);
        expect(
          own.calls().filter((call) => /new-session/u.test(call) && !/ -N /u.test(call)),
        ).toEqual([]);
        const app = await own.openApp();
        own.wake(pid);
        await app.shows("work");
        expect(Number(own.tmux("display-message", "-p", "#{pid}"))).toBe(pid);
        // The views that an earlier daemon left behind go now.
        await vi.waitFor(() => expect(own.tmux("list-sessions")).not.toContain(view));
        const { made, error } = await own.create();
        expect(error).toBeUndefined();
        expect(made).not.toBe("");
        await app.shows(made);
        expect(Number(own.tmux("display-message", "-p", "#{pid}"))).toBe(pid);
        expect(replacements).not.toContain(true);
      },
    );

    it("shows a healthy tmux that was too slow for the start", async () => {
      const own = machine(kind);
      own.startServer("work");
      writeFileSync(join(own.root, "slow"), "");
      await own.start(6_000);
      expect((await own.list())[0]!.state).toBe("offline");
      const app = await own.openApp();
      rmSync(join(own.root, "slow"));
      await app.shows("work");
    });

    it("starts when tmux freezes halfway, and cleans up the old views later", async () => {
      const own = machine(kind);
      const pid = own.startServer("work");
      const id = randomUUID();
      const view = groupedTmuxViewSessionName(id, 0);
      own.tmux("new-session", "-d", "-s", view, "exec sleep 300");
      own.tmux("set-environment", "-t", view, GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT, `v1:${id}:0`);
      writeFileSync(join(own.root, "freeze"), String(pid));
      await own.start(20_000);
      expect((await own.list("?reasons=1"))[0]).toMatchObject({ reason: "not-answering" });
      const app = await own.openApp();
      rmSync(join(own.root, "freeze"));
      own.wake(pid);
      await app.shows("work");
      expect(own.tmux("list-sessions")).not.toContain(view);
    });
  });

  describe.each(kinds)("after a late start, with a socket %s", (kind) => {
    const taken = async () => {
      const own = machine(kind);
      await own.start(5_000);
      expect(await own.proves()).toBe("unbound-name");
      const pid = own.startServer("first");
      await vi.waitFor(async () => expect((await own.list())[0]!.state).toBe("online"), {
        timeout: 10_000,
      });
      expect(await own.proves()).toBe("live");
      return { own, pid };
    };

    it("proves nothing while its server is frozen or has no socket file (#1268)", async () => {
      const { own, pid } = await taken();
      sendSignal(pid, "SIGSTOP");
      expect(await own.proves()).toBeNull();
      own.wake(pid);
      await vi.waitFor(async () => expect(await own.proves()).toBe("live"), { timeout: 10_000 });
      unlinkSync(own.socket);
      expect(await own.proves()).toBeNull();
      // tmux makes its file again, and the daemon goes on with it.
      sendSignal(pid, "SIGUSR1");
      await vi.waitFor(async () => expect(await own.proves()).toBe("live"), { timeout: 15_000 });
    });

    it.each(["room in its queue", "a full queue"])(
      "proves nothing while the next server is frozen with %s (#1268)",
      async (queue) => {
        const { own } = await taken();
        own.tmux("kill-server");
        const next = own.startServer("second");
        sendSignal(next, "SIGSTOP");
        if (queue === "a full queue") await own.fillQueue();
        expect(await own.proves()).toBeNull();
        own.wake(next);
        await vi.waitFor(async () => expect(await own.proves()).toBe("live"), { timeout: 15_000 });
      },
    );
  });

  it.each([
    ["the same link", "with a healthy tmux", "link"],
    ["the same link", "with a slow tmux", "link"],
    ["its own path", "with a healthy tmux", "direct"],
    ["its own path", "with a slow tmux", "direct"],
    ["its own path", "with a slow tmux and a list from an older version", "direct"],
  ])(
    "doesn't give a saved id to the server that the link leads to now, by %s, %s (#1269)",
    async (_, speed, way) => {
      const own = machine("path");
      own.startServer("work");
      const link = join(own.root, "link");
      symlinkSync(join(own.socket, ".."), link);
      process.env.TMUX_IDE_TMUX_SOCKET_PATH = join(link, "own");
      const first = await own.start(5_000);
      const [{ serverId }] = (await own.list()) as [Row];
      await first.stop({ gracefulMs: 100 });
      if (speed.includes("older")) {
        const file = ["home/runtime", "home"]
          .map((path) => join(own.root, path, "tmux-server-places.json"))
          .find(existsSync);
        rmSync(file!);
      }
      const elsewhere = join(own.root, "elsewhere");
      mkdirSync(elsewhere, { mode: 0o700 });
      own.startServer("another", join(elsewhere, "own"));
      unlinkSync(link);
      symlinkSync(elsewhere, link);
      if (way === "direct") process.env.TMUX_IDE_TMUX_SOCKET_PATH = join(elsewhere, "own");
      if (speed.includes("slow")) writeFileSync(join(own.root, "slow"), "");
      await own.start(6_000);
      rmSync(join(own.root, "slow"), { force: true });
      await vi.waitFor(
        async () =>
          expect((await own.list()).filter(({ state }) => state === "online")).toHaveLength(1),
        { timeout: 10_000 },
      );
      expect((await own.list()).map((row) => row.serverId)).not.toContain(serverId);
    },
  );

  it("gives a server that froze during the start an owner of its own, also when it is back at once", async () => {
    const own = machine("path");
    const pid = String(own.startServer("work"));
    writeFileSync(join(own.root, "freeze"), pid);
    writeFileSync(join(own.root, "thaw"), pid);
    const handle = await own.start(20_000);
    expect(existsSync(join(own.root, "freeze"))).toBe(false);
    await vi.waitFor(async () => expect((await own.list())[0]!.state).toBe("online"), {
      timeout: 10_000,
    });
    // What the start built for it is incomplete, so that must not go on.
    expect((await own.list())[0]!.generation).not.toBe(handle.instanceId);
  });

  it("keeps the id of its saved server, saved by another path, when tmux is slow (#1269)", async () => {
    const own = machine("path");
    own.startServer("work");
    const link = join(own.root, "link");
    symlinkSync(join(own.socket, ".."), link);
    process.env.TMUX_IDE_TMUX_SOCKET_PATH = join(link, "own");
    const first = await own.start(5_000);
    const [{ serverId }] = (await own.list()) as [Row];
    await first.stop({ gracefulMs: 100 });
    process.env.TMUX_IDE_TMUX_SOCKET_PATH = own.socket;
    writeFileSync(join(own.root, "slow"), "");
    await own.start(6_000);
    expect(await own.list()).toEqual([expect.objectContaining({ serverId, state: "offline" })]);
    rmSync(join(own.root, "slow"));
    await vi.waitFor(async () => expect((await own.list())[0]!.state).toBe("online"), {
      timeout: 10_000,
    });
    expect((await own.list()).map((row) => row.serverId)).toEqual([serverId]);
    // With its own path: the link can lead to another server later.
    const file = ["home/runtime/tmux-servers.json", "home/tmux-servers.json"]
      .map((path) => join(own.root, path))
      .find(existsSync);
    expect(JSON.parse(readFileSync(file!, "utf8")).servers).toMatchObject([
      { serverId, selector: { kind: "path", path: own.socket } },
    ]);
  });

  // #1268: the app showed the second server, and commands from inside it were refused.
  it.each([
    ["path", "without"],
    ["name", "without"],
    ["path", "beside"],
  ] as const)(
    "lets a command join after a tmux by %s was replaced, started %s one",
    async (kind, start) => {
      const own = machine(kind);
      let pid = start === "beside" ? own.startServer("first") : 0;
      const { instanceId } = await own.start(5_000);
      const joined = `joined ${instanceId}`;
      const state = (expected: string) =>
        vi.waitFor(async () => expect((await own.list())[0]!.state).toBe(expected), {
          timeout: 10_000,
        });
      const end = async () => {
        own.tmux("kill-server");
        await state("offline");
      };
      if (start === "without") {
        expect(await own.join()).toBe(joined);
        pid = own.startServer("first");
      }
      await state("online");
      expect(await own.join(kind === "path" ? { pid } : undefined)).toBe(joined);
      await end();
      expect(await own.join()).toBe(joined);
      // With one server from the start, the next one restarts the daemon.
      if (start === "beside") return;
      const second = own.startServer("second");
      await state("online");
      expect(await own.join(kind === "path" ? { pid: second } : undefined)).toBe(joined);
      const other = join(own.root, "other.sock");
      const elsewhere = own.startServer("elsewhere", other);
      expect(await own.join({ pid: elsewhere, socket: other })).toMatch(/different tmux server/u);
      sendSignal(second, "SIGSTOP");
      expect(await own.proves()).toBeNull();
      // Which of the two it says depends on which side gives up first.
      expect(await own.join()).toMatch(
        /^(?:Cannot prove the requested tmux server|The canonical daemon control plane did not become ready)/u,
      );
      own.wake(second);
      expect(await own.join()).toBe(joined);
    },
  );

  it("doesn't wait for another saved server that is frozen", async () => {
    const own = machine("path");
    own.startServer("work");
    const other = join(own.root, "other.sock");
    const pid = own.startServer("elsewhere", other);
    const file = join(own.root, "home/runtime/tmux-servers.json");
    await own.start(5_000).then((handle) => handle.stop({ gracefulMs: 100 }));
    const path = [file, join(own.root, "home/tmux-servers.json")].find(existsSync);
    expect(path).toBeDefined();
    const saved = JSON.parse(readFileSync(path!, "utf8")) as { servers: object[] };
    const serverId = `tmux-server.${randomUUID().replaceAll("-", "")}`;
    saved.servers.push({ serverId, label: "Other", selector: { kind: "path", path: other } });
    writeFileSync(path!, JSON.stringify(saved));
    sendSignal(pid, "SIGSTOP");
    await own.start(5_000);
    const byId = async () =>
      (await own.list("?reasons=1")).find((row) => row.serverId === serverId);
    expect(await byId()).toMatchObject({ state: "offline", reason: "not-answering" });
    expect((await own.list())[0]!.state).toBe("online");
    const app = await own.openApp();
    own.wake(pid);
    await app.shows("elsewhere");
    expect((await byId())!.state).toBe("online");
  });

  it("opens a terminal once tmux wakes, also when the first try met a frozen one", async () => {
    const own = machine("path");
    const pid = own.startServer("kept");
    own.tmux("set-option", "-p", "-t", "kept:0.0", "@tmux_ide_pane_id", "pane.kept");
    const handle = await own.start(5_000);
    const open = async () => {
      const requestId = randomUUID();
      const response = await fetch(`${handle.apiBaseUrl}${TERMINAL_ATTACHMENT_ISSUE_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${own.root}`,
          "Content-Type": "application/json",
          Origin: "tmux-ide://app",
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:late-tmux",
          "X-Tmux-Ide-Request-Id": requestId,
        },
        body: JSON.stringify({
          requestId,
          expectedDaemonInstanceId: handle.instanceId,
          attachment: {
            protocolVersion: TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
            target: { workspaceName: "kept", semanticPaneId: "pane.kept" },
            viewerMode: "interactive",
            geometryOwnership: "passive",
            viewport: { cols: 100, rows: 30 },
          },
        }),
      });
      return ((await response.json()) as { status: string }).status;
    };
    sendSignal(pid, "SIGSTOP");
    expect(await open()).toBe("error");
    own.wake(pid);
    await vi.waitFor(async () => expect(await open()).toBe("issued"), { timeout: 10_000 });
  });

  it("ends the start for one session only when tmux says that it isn't there", async () => {
    const own = machine("path");
    await expect(own.start(5_000, { sessionName: "work" })).rejects.toThrow("does not exist");
    const pid = own.startServer("work");
    await expect(own.start(5_000, { sessionName: "missing" })).rejects.toThrow("does not exist");
    sendSignal(pid, "SIGSTOP");
    await own.start(6_000, { sessionName: "work" });
    own.wake(pid);
  });
});
