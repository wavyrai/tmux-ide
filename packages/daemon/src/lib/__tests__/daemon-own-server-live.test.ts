/**
 * Two tmux servers hold a session of the same name (#1150). Everything the
 * daemon is asked to read, type, end or start happens on the server it was set
 * to, and never on the one a plain `tmux` would reach.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { registerProject } from "../project-registry.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";

import { watchEventLoop } from "./event-loop-gap.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
// The guard keeps named sockets in its own directory, not in /tmp/tmux-<uid>.
const guarded = vi.hoisted(() => ({ directory: "" }));
guarded.directory = join(dirname(executable), `tmux-${process.getuid!()}`);
vi.mock("../tmux-server-registration.ts", async (original) => ({
  ...(await original<typeof import("../tmux-server-registration.ts")>()),
  tmuxSelectorSocketPath: (selector: { kind: string; path?: string; name?: string }) =>
    selector.path ?? `${guarded.directory}/${selector.name}`,
}));
const BUILT_CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));
vi.mock("../cli-command.ts", () => ({ resolveCliCommand: () => [process.execPath, BUILT_CLI] }));
const NAME = "twin";

type Server = (...args: string[]) => string;

describe.skipIf(!executable).sequential.each(["path", "name", "inside"] as const)(
  "a daemon set to its server by %s, next to a server with the same session",
  { timeout: 60_000 },
  (selection) => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-own-server-"));
    const project = join(root, "project");
    const calls = join(root, "calls.log");
    const ownSocket = join(root, "own.sock");
    const ownName = `own-${randomUUID().slice(0, 8)}`;
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    let handle: EmbeddedDaemonHandle | null = null;
    let registry: WorkspaceRegistry;

    const server =
      (prefix: readonly string[], directory?: string): Server =>
      (...args) =>
        execFileSync(executable, [...prefix, "-f", "/dev/null", ...args], {
          cwd: root,
          env: { ...process.env, TMUX: "", ...(directory ? { TMUX_TMPDIR: directory } : {}) },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trimEnd();
    const guardDirectory = dirname(executable);
    const own =
      selection === "name" ? server(["-L", ownName], guardDirectory) : server(["-S", ownSocket]);
    // Where a call without a server ends up: the default server of TMUX_TMPDIR.
    const other = server([], root);

    const post = async (path: string, body: unknown = {}) => {
      const response = await fetch(`${handle!.apiBaseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": randomUUID(),
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:own-server",
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const get = async (path: string) =>
      (
        await fetch(`${handle!.apiBaseUrl}${path}`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        })
      ).text();
    /** The pid of the session's first pane: another one means that it was made again. */
    const session = (on: Server) => {
      try {
        return on("list-panes", "-s", "-t", `=${NAME}`, "-F", "#{pane_pid}").split("\n")[0]!;
      } catch {
        return null;
      }
    };
    const screen = (on: Server) => on("capture-pane", "-p", "-t", `=${NAME}:`);
    const start = (on: Server, title: string) => {
      if (session(on)) on("kill-session", "-t", `=${NAME}`);
      on("new-session", "-d", "-x", "100", "-y", "30", "-s", NAME, "-c", project, "exec cat");
      on("select-pane", "-t", `=${NAME}:`, "-T", title);
    };

    const config = (before = "") =>
      writeFileSync(
        join(project, ".tmux-ide", "workspace.yml"),
        `version: 1\nname: ${NAME}\n${before && `before: ${JSON.stringify(before)}\n`}terminal:\n  rows:\n    - panes:\n        - title: Fresh\n          command: cat\n`,
      );

    beforeAll(async () => {
      const bin = join(root, "bin");
      mkdirSync(bin);
      mkdirSync(join(project, ".tmux-ide"), { recursive: true });
      writeFileSync(calls, "");
      config();
      // Notes who called and how, then runs the guarded tmux.
      writeFileSync(
        join(bin, "tmux"),
        `#!/bin/sh\necho "$PPID [$TMUX_TMPDIR] $*" | head -1 >> '${calls}'\nexec '${executable}' "$@"\n`,
      );
      writeFileSync(
        join(bin, "tmux-ide"),
        `#!/bin/sh\nexec '${process.execPath}' '${BUILT_CLI}' "$@"\n`,
      );
      for (const file of ["tmux", "tmux-ide"]) chmodSync(join(bin, file), 0o755);
      own("new-session", "-d", "-s", "keep", "cat");
      other("new-session", "-d", "-s", "keep", "cat");
      const inside = (on: Server) => on("display-message", "-p", "#{socket_path},#{pid},0");
      const env: Record<string, string | undefined> = {
        TMUX: { path: inside(other), name: undefined, inside: inside(own) }[selection],
        TMUX_PANE: undefined,
        TMUX_TMPDIR: root,
        TMUX_IDE_TMUX_BIN: join(bin, "tmux"),
        TMUX_IDE_TMUX_SOCKET_PATH: selection === "path" ? ownSocket : undefined,
        TMUX_IDE_TMUX_SOCKET_NAME: selection === "name" ? ownName : undefined,
        TMUX_IDE_HOME: join(root, "home"),
        TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
        TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
        TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
        TMUX_IDE_CONFIG: join(root, "config.json"),
        TMUX_IDE_SESSION: undefined,
        TMUX_IDE_PORT_FORWARD: "off",
        PATH: `${bin}:${process.env.PATH}`,
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      registry = new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => [],
      });
      _setDefaultWorkspaceRegistryForTests(registry);
      await registerProject({ dir: project, name: NAME });
      start(own, "Own");
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      if (!registry.has(NAME))
        registry.add({
          name: NAME,
          sessionName: NAME,
          projectDir: project,
          ideConfigPath: null,
          configKind: "workspace",
          configPath: join(project, ".tmux-ide", "workspace.yml"),
          hasWorkspaceConfig: true,
        });
    });

    afterAll(async () => {
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      for (const on of [own, other])
        try {
          on("kill-server");
        } catch {
          // Already gone.
        }
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      rmSync(root, { recursive: true, force: true });
    });

    let before: { own: string; other: string };
    beforeEach(() => {
      start(own, "Own");
      start(other, "Other");
      before = { own: session(own)!, other: session(other)! };
    });
    /** Every tmux call of the daemon itself, as `[its TMUX_TMPDIR] arguments`. */
    const daemonCalls = () =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`${process.pid} `))
        .map((line) => line.slice(line.indexOf(" ") + 1));
    const otherUntouched = () => {
      expect(session(other)).toBe(before.other);
      expect(screen(other).trim()).toBe("");
    };

    it.each([
      ["send", { target: "Own", message: "typed-here" }],
      ["inject", { text: "typed-here" }],
    ])("/%s types there", async (route, body) => {
      expect(await post(`/api/project/${NAME}/${route}`, body)).toMatchObject({ status: 200 });
      await expect.poll(() => screen(own)).toContain("typed-here");
      otherUntouched();
    });

    it("/send does not find a pane that only the other server has", async () => {
      const answer = await post(`/api/project/${NAME}/send`, { target: "Other", message: "x" });
      expect(answer.status).toBe(404);
      otherUntouched();
    });

    it.each([
      [`/api/project/${NAME}/stop`, {}],
      ["/api/v2/action/project.stop", { name: NAME }],
    ])("%s ends that session", async (path, body) => {
      expect(await post(path, body)).toMatchObject({ status: 200, body: { ok: true } });
      expect(session(own)).toBeNull();
      otherUntouched();
    });

    describe("next to a newer session whose name begins the same", () => {
      const LONGER = `${NAME}-long`;
      const STOPS = [
        [`/api/project/${NAME}/stop`, {}],
        ["/api/v2/action/project.stop", { name: NAME }],
      ] as const;
      // By whole name: `list-panes -t =twin` also finds `twin-long`.
      const running = () => own("list-sessions", "-F", "#{session_name}").split("\n");
      const pidOfLonger = () => own("list-panes", "-s", "-t", `=${LONGER}:`, "-F", "#{pane_pid}");
      let longer: string;

      beforeEach(() => {
        own("new-session", "-d", "-s", LONGER, "-c", root, "exec cat");
        longer = pidOfLonger();
      });
      afterEach(() => {
        config();
        if (running().includes(LONGER)) own("kill-session", "-t", `=${LONGER}`);
      });

      it.each(STOPS)("%s ends the project's own session", async (path, body) => {
        expect(running()).toContain(NAME);
        const answer = await post(path, body);
        expect(running()).not.toContain(NAME);
        expect(JSON.stringify(answer.body)).toMatch(/"status":"stopped"|"stopped":true/u);
        // Once more: the longer name is no reason to say or to end anything.
        const again = await post(path, body);
        expect(JSON.stringify(again.body)).not.toMatch(/"status":"stopped"|"stopped":true/u);
        expect(pidOfLonger()).toBe(longer);
        otherUntouched();
      });

      it.each(STOPS)(
        "%s during a before hook ends a session that came in that time",
        async (path, body) => {
          const note = join(root, "hook-runs");
          rmSync(note, { force: true });
          config(`echo > ${note}; sleep 30`);
          const restart = post(`/api/project/${NAME}/restart`);
          await vi.waitFor(() => expect(existsSync(note)).toBe(true), 5_000);
          expect(running()).not.toContain(NAME);
          own("new-session", "-d", "-s", NAME, "-c", project, "exec cat");
          const answer = await post(path, body);
          // "Stopped" is only true when nothing of that name runs.
          expect(running()).not.toContain(NAME);
          expect(JSON.stringify(answer.body)).toMatch(/"status":"stopped"|"stopped":true/u);
          expect(JSON.stringify((await restart).body)).toContain("the project was stopped");
          expect(running()).not.toContain(NAME);
          expect(pidOfLonger()).toBe(longer);
          otherUntouched();
        },
      );
    });

    it.each([
      [`/api/project/${NAME}/stop`, {}],
      ["/api/v2/action/project.stop", { name: NAME }],
      [`/api/project/${NAME}/send`, { target: "Longer", message: "x" }],
      [`/api/project/${NAME}/inject`, { text: "x" }],
      [`/api/project/${NAME}/restart`, {}],
      ["/api/v2/action/project.restart", { name: NAME }],
    ])("%s does not reach a session whose name only begins like it", async (path, body) => {
      const longer = `=${NAME}-long:`;
      own("kill-session", "-t", `=${NAME}:`);
      own("new-session", "-d", "-s", `${NAME}-long`, "-c", project, "exec cat");
      try {
        own("select-pane", "-t", longer, "-T", "Longer");
        const facts = () => [
          own("list-panes", "-s", "-t", longer, "-F", "#{pane_pid} #{window_id} #{pane_title}"),
          own("capture-pane", "-p", "-t", longer),
        ];
        const was = facts();
        const answer = await post(path, body);
        expect(JSON.stringify(answer.body)).not.toMatch(/"status":"stopped"|"stopped":true/u);
        expect(facts()).toEqual(was);
      } finally {
        own("kill-session", "-t", longer);
      }
      otherUntouched();
    });

    it.each([
      [`/api/project/${NAME}/restart`, {}],
      ["/api/v2/action/project.restart", { name: NAME }],
    ])("%s ends that session and makes it again", async (path, body) => {
      expect(await post(path, body)).toMatchObject({ status: 200, body: { ok: true } });
      expect(session(own)).toMatch(/^\d+$/u);
      expect(session(own)).not.toBe(before.own);
      otherUntouched();
    });

    const RESTARTS = [
      [`/api/project/${NAME}/restart`, {}],
      ["/api/v2/action/project.restart", { name: NAME }],
    ] as const;
    const alive = (pid: number) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };

    it.each([
      ...RESTARTS,
      ["/api/v2/action/project.launch", { name: NAME }],
      ["/api/v2/action/project.openTerminal", { name: NAME }],
    ])("%s leaves the work to a command beside the daemon", async (path, body) => {
      if (!path.endsWith("restart")) own("kill-session", "-t", `=${NAME}`);
      const from = daemonCalls().length;
      expect(await post(path, body)).toMatchObject({ status: 200, body: { ok: true } });
      expect(session(own)).toMatch(/^\d+$/u);
      expect(session(own)).not.toBe(before.own);
      // In the daemon itself a start is more than a hundred calls, and typing waits for them.
      expect(daemonCalls().slice(from).length).toBeLessThan(30);
      otherUntouched();
    });

    it.each(RESTARTS)("%s keeps the daemon going during a slow before hook", async (path, body) => {
      config("sleep 5");
      own("new-session", "-d", "-s", "typist", "-x", "100", "-y", "30", "exec cat");
      if (!registry.has("typist"))
        registry.add({ name: "typist", sessionName: "typist", projectDir: root });
      try {
        const loop = watchEventLoop();
        const running = post(path, body);
        await pause(500);
        // A second start is refused, and leaves the first one alone.
        const second = await post(path, body);
        expect(JSON.stringify(second.body)).toContain("already starting");
        const delays: number[] = [];
        for (let i = 0; i < 10; i++) {
          const from = performance.now();
          const answer = await post(`/api/project/typist/inject`, { text: `k${i}.` });
          expect(answer.status).toBe(200);
          await vi.waitFor(
            () => expect(own("capture-pane", "-p", "-t", "=typist:")).toContain(`k${i}.`),
            {
              timeout: 5_000,
              interval: 10,
            },
          );
          delays.push(performance.now() - from);
        }
        // The hook still runs, so all of that was during it.
        expect(session(own)).toBeNull();
        const longest = loop.stop();
        expect(Math.max(...delays)).toBeLessThan(1_000);
        expect(longest).toBeLessThan(1_000);
        expect(await running).toMatchObject({ status: 200, body: { ok: true } });
        expect(session(own)).toMatch(/^\d+$/u);
        otherUntouched();
      } finally {
        config();
        own("kill-session", "-t", "=typist");
      }
    });

    it.each(RESTARTS)("%s says what a failing before hook said", async (path, body) => {
      config("echo no-such-package >&2; exit 3");
      const answer = await post(path, body).finally(() => config());
      for (const part of ["before hook failed", "exit code 3", "no-such-package"])
        expect(JSON.stringify(answer.body)).toContain(part);
      expect(session(own)).toBeNull();
    });

    it.each(RESTARTS)("%s: what a before hook leaves running can write on", async (path, body) => {
      const note = join(root, "output");
      rmSync(note, { force: true });
      // A pipe would end with the daemon, and with it most programs that write to it.
      config(
        `(k=; [ -p /dev/fd/1 ] && k=pipe; [ -p /dev/fd/2 ] && k=$k-pipe; sleep 1; echo later; echo "is:$k" > ${note}.new; mv ${note}.new ${note}) &`,
      );
      const answer = await post(path, body).finally(() => config());
      expect(answer).toMatchObject({ status: 200, body: { ok: true } });
      await vi.waitFor(() => expect(existsSync(note)).toBe(true), 5_000);
      expect(readFileSync(note, "utf8").trim()).toBe("is:");
      const logs = join(root, "registry", "project-logs");
      expect(readdirSync(logs)).toHaveLength(1);
      expect(readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")).toContain("later");
    });

    it("gives the before hook the project's folder and the daemon's server", async () => {
      config(`pwd > ${root}/hook; tmux display-message -p '#{socket_path}' >> ${root}/hook`);
      await post(`/api/project/${NAME}/restart`).finally(() => config());
      expect(readFileSync(join(root, "hook"), "utf8").trim().split("\n")).toEqual([
        project,
        own("display-message", "-p", "#{socket_path}"),
      ]);
    });

    const STARTS = [
      [`/api/project/${NAME}/restart`, {}, `/api/project/${NAME}/stop`, {}],
      [
        "/api/v2/action/project.restart",
        { name: NAME },
        "/api/v2/action/project.stop",
        { name: NAME },
      ],
      [
        "/api/v2/action/project.launch",
        { name: NAME },
        "/api/v2/action/project.stop",
        { name: NAME },
      ],
    ] as const;
    const STOPPED = /"status":"stopped"|"stopped":true/u;
    const says = (answer: { body: unknown }) => JSON.stringify(answer.body);

    it.each(STARTS)(
      "%s: Stop ends the before hook (%o, %s)",
      async (path, body, stop, stopBody) => {
        const note = join(root, "stopped-child");
        rmSync(note, { force: true });
        if (path.endsWith("launch")) own("kill-session", "-t", `=${NAME}`);
        // It takes a moment to end, so that the second Stop arrives before that.
        config(
          `trap 'sleep 0.5; exit 1' TERM; sh -c 'trap "" TERM; echo $$ > ${note}; sleep 30' & sleep 30`,
        );
        try {
          const running = post(path, body);
          const child = await vi.waitFor(() => {
            const pid = Number(readFileSync(note, "utf8"));
            expect(pid).toBeGreaterThan(0);
            return pid;
          }, 5_000);
          // Twice at once: both say that it was stopped.
          const [first, second] = await Promise.all([post(stop, stopBody), post(stop, stopBody)]);
          expect(says(first)).toMatch(STOPPED);
          expect(says(second)).toMatch(STOPPED);
          expect(says(await running)).toContain("the project was stopped");
          await vi.waitFor(() => expect(alive(child)).toBe(false), 2_000);
          expect(session(own)).toBeNull();
          // Once more: now there is nothing.
          expect(says(await post(stop, stopBody))).not.toMatch(STOPPED);
          config();
          expect(await post("/api/v2/action/project.launch", { name: NAME })).toMatchObject({
            status: 200,
            body: { ok: true, result: { started: true } },
          });
          expect(session(own)).toMatch(/^\d+$/u);
          otherUntouched();
        } finally {
          config();
        }
      },
    );

    it.each(STARTS)(
      "%s: Stop at any moment of a start leaves no session (%o, %s)",
      async (path, body, stop, stopBody) => {
        const note = join(root, "hook-end");
        config(`sleep 0.2; echo > ${note}`);
        try {
          // From before the hook to after its end; `end` is the moment it ends.
          for (const wait of [
            0,
            5,
            100,
            190,
            200,
            210,
            220,
            240,
            300,
            "end",
            "end",
            "end",
          ] as const) {
            rmSync(note, { force: true });
            if (path.endsWith("launch")) {
              if (session(own)) own("kill-session", "-t", `=${NAME}`);
            } else if (!session(own)) await post("/api/v2/action/project.launch", { name: NAME });
            rmSync(note, { force: true });
            const running = post(path, body);
            if (wait !== "end") await pause(wait);
            else while (!existsSync(note)) await pause(1);
            const answer = await post(stop, stopBody);
            await running;
            const left = session(own);
            // A Stop that got in before the start is the one case with a session.
            if (left !== null) {
              expect([wait, "early"]).toEqual([expect.toBeOneOf([0, 5]), "early"]);
            } else expect([wait, says(answer)]).toEqual([wait, expect.stringMatching(STOPPED)]);
          }
          otherUntouched();
        } finally {
          config();
        }
      },
      180_000,
    );

    it("/launch does not take the other server's session for a running one", async () => {
      own("kill-session", "-t", `=${NAME}`);
      expect(await post(`/api/project/${NAME}/launch`)).toMatchObject({ status: 404 });
      otherUntouched();
    });

    it("project.launch starts the session though the other server has one", async () => {
      own("kill-session", "-t", `=${NAME}`);
      expect(await post("/api/v2/action/project.launch", { name: NAME })).toMatchObject({
        status: 200,
        body: { ok: true, result: { started: true } },
      });
      expect(session(own)).toMatch(/^\d+$/u);
      otherUntouched();
    });

    it.each([`/api/project/${NAME}`, `/api/project/${NAME}/panes`])(
      "%s shows that server's panes",
      async (path) => {
        const answer = await get(path);
        expect(answer).toContain("Own");
        expect(answer).not.toContain("Other");
      },
    );

    it("ends the before hook and all that it started when the daemon stops", async () => {
      config(`sh -c 'trap "" TERM; echo $$ > ${root}/child; sleep 60' & sleep 60`);
      const running = post(`/api/project/${NAME}/restart`).catch(() => undefined);
      const child = await vi.waitFor(
        () => Number(readFileSync(join(root, "child"), "utf8")),
        5_000,
      );
      expect(alive(child)).toBe(true);
      await handle!.stop({ gracefulMs: 100 });
      handle = null;
      await running;
      await vi.waitFor(() => expect(alive(child)).toBe(false), 2_000);
      expect(session(own)).toBeNull();
      otherUntouched();
    });

    it("names its server in every tmux call the daemon made", () => {
      const daemon = daemonCalls();
      expect(daemon.length).toBeGreaterThan(20);
      const socket = own("display-message", "-p", "#{socket_path}");
      // A name is looked up in TMUX_TMPDIR, so with one there it may be another server.
      const named = [`-S ${ownSocket}`, `-S ${socket}`, `[] -L ${ownName}`, "-V"];
      expect(
        daemon.filter((line) => {
          const call = line.replace(/^(\[.*?\]) (?:-[uN] |-C )*/u, "$1 ");
          return !named.some(
            (start) => call.startsWith(start) || call.replace(/^\[.*?\] /u, "").startsWith(start),
          );
        }),
      ).toEqual([]);
    });
  },
);
