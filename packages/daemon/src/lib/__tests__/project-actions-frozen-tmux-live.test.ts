/**
 * Someone launches, stops or opens a project while tmux is frozen (#1238). The
 * daemon goes on for everybody else, nothing starts or ends, and nobody hears
 * that something isn't there or was done when tmux never said so.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fleetSessionIdForName } from "../../command-center/resources/fleet-catalog.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { registerProject } from "../project-registry.ts";
import {
  getDefaultWorkspaceRegistry,
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../workspace-registry.ts";
import { processId, sendSignal } from "../../../test-support/process-signal.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const BUILT_CLI = fileURLToPath(new URL("../../../../../bin/cli.js", import.meta.url));
vi.mock("../cli-command.ts", () => ({ resolveCliCommand: () => [process.execPath, BUILT_CLI] }));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `work` and `idle` are projects, and only `work` runs. `loose` runs and is no project. */
const ACTIONS: readonly [path: string, body: object][] = [
  ["/api/project/work/launch", {}],
  ["/api/project/work/restart", {}],
  ["/api/project/work/stop", {}],
  ["/api/project/work/inject", { text: "never" }],
  ["/api/project/work/send", { target: "%0", message: "never" }],
  ["/api/v2/action/project.launch", { name: "idle" }],
  ["/api/v2/action/project.openTerminal", { name: "idle" }],
  ["/api/v2/action/project.stop", { name: "work" }],
  ["/api/v2/action/project.restart", { name: "loose" }],
  ["/api/v2/action/project.activate", { name: "loose" }],
  ["/api/v2/action/config.set", { projectName: "loose", path: "name", value: "other" }],
];

describe
  .skipIf(!executable)
  .sequential("a project beside a frozen tmux", { timeout: 90_000 }, () => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-frozen-project-"));
    const socket = join(root, "s");
    const calls = join(root, "calls.log");
    /**
     * While one of these files is there, tmux freezes before a `kill-session`,
     * after a `new-session`, before one, before a new session gets its last
     * mark, before a text is typed, or before Enter.
     */
    const freezeAt = {
      end: join(root, "freeze-end"),
      start: join(root, "freeze-start"),
      ask: join(root, "freeze-ask"),
      mark: join(root, "freeze-mark"),
      text: join(root, "freeze-text"),
      enter: join(root, "freeze-enter"),
    };
    const ownerToken = `fixture-${randomUUID()}`;
    const saved = new Map<string, string | undefined>();
    const waiting: Socket[] = [];
    let handle: EmbeddedDaemonHandle | null = null;
    let serverPid = 0;
    let thaw: ChildProcess | null = null;

    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    const sessions = () =>
      tmux("list-panes", "-a", "-F", "#{session_name} #{pane_pid}").split("\n").sort();
    const names = () => tmux("list-sessions", "-F", "#{session_name}").split("\n").sort();
    const called = (command: string) =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.includes(` ${command} `)).length;
    /** The same quoted, in a command that checks its server first. The updater has its own one. */
    const asked = (command: string) =>
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line.includes(command) && !line.includes("_tmux-ide")).length;
    const post = async (path: string, body: object = {}, operation: string = randomUUID()) => {
      const answer = await fetch(`${handle!.apiBaseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
          "X-Tmux-Ide-Operation-Id": operation,
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle!.instanceId,
          "X-Tmux-Ide-Host-Client-Id": "embedded:frozen-project",
        },
        body: JSON.stringify(body),
      });
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
    };
    /** The answer to `asked`, while somebody else asks for the daemon's health all the time. */
    const besideOthers = async <T>(asked: Promise<T>): Promise<T> => {
      let busy = true;
      const done = asked.finally(() => (busy = false));
      const waited: number[] = [];
      while (busy) {
        const from = performance.now();
        expect((await fetch(`${handle!.apiBaseUrl}/healthz`)).status).toBe(200);
        await pause(20);
        // The pause counts too: the daemon is in this process, so it holds that up as well.
        waited.push(performance.now() - from);
      }
      expect(waited.length).toBeGreaterThan(0);
      // A call that blocks the daemon takes 5 s here, or as long as tmux is frozen.
      expect(Math.max(...waited)).toBeLessThan(1_000);
      return done;
    };

    /** tmux goes on by itself after a while, or a daemon that waits for it would stop this test too. */
    const thawLater = () => {
      const line = `sleep 40; kill -CONT ${processId(serverPid)}`;
      thaw = spawn("/bin/sh", ["-c", line], { stdio: "ignore", detached: true });
    };
    const freeze = () => {
      thawLater();
      sendSignal(serverPid, "SIGSTOP");
    };
    const goOn = () => {
      if (thaw?.pid) process.kill(-thaw.pid, "SIGKILL");
      thaw = null;
      if (serverPid) sendSignal(serverPid, "SIGCONT");
      for (const client of waiting.splice(0)) client.destroy();
    };
    /** Connects until the system refuses. On Linux the next client waits, on macOS it is refused. */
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

    beforeAll(async () => {
      const wrapper = join(root, "tmux");
      writeFileSync(calls, "");
      writeFileSync(
        wrapper,
        `#!/bin/sh
echo " $* " >> '${calls}'
case " $* " in
*" kill-session "*) [ -f '${freezeAt.end}' ] && kill -STOP $(cat '${root}/pid') ;;
*" send-keys "*" Enter "*) [ -f '${freezeAt.enter}' ] && kill -STOP $(cat '${root}/pid') ;;
*" send-keys "*) [ -f '${freezeAt.text}' ] && kill -STOP $(cat '${root}/pid') ;;
*if-shell*set-option*@tmux_ide_workspace_name*|*if-shell*set-option*@tmux_ide_adopted*) [ -f '${freezeAt.mark}' ] && kill -STOP $(cat '${root}/pid') ;;
*if-shell*new-session*|*if-shell*new-window*|*if-shell*split-window*|*" new-session "*)
  [ -f '${freezeAt.ask}' ] && kill -STOP $(cat '${root}/pid')
  if [ -f '${freezeAt.start}' ]; then
    '${executable}' "$@"; result=$?
    kill -STOP $(cat '${root}/pid')
    exit $result
  fi ;;
esac
exec '${executable}' "$@"
`,
      );
      chmodSync(wrapper, 0o755);
      const env: Record<string, string | undefined> = {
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
        TMUX_IDE_TMUX_BIN: wrapper,
        TMUX_IDE_PORT_FORWARD: "off",
      };
      for (const [key, value] of Object.entries(env)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const registry = new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => [],
      });
      _setDefaultWorkspaceRegistryForTests(registry);
      for (const name of ["work", "idle", "loose"]) {
        const folder = join(root, name);
        mkdirSync(join(folder, ".tmux-ide"), { recursive: true });
        writeFileSync(
          join(folder, ".tmux-ide", "workspace.yml"),
          `version: 1\nname: ${name}\nterminal:\n  rows:\n    - panes:\n        - title: Fresh\n          command: cat\n`,
        );
        if (name !== "loose") await registerProject({ dir: folder, name });
      }
      tmux("new-session", "-d", "-s", "loose", "-c", join(root, "loose"), "exec cat");
      serverPid = processId(tmux("display-message", "-p", "#{pid}"));
      writeFileSync(join(root, "pid"), String(serverPid));
      handle = await startEmbeddedDaemon({ localBypassToken: ownerToken, silent: true });
      if (!registry.has("work"))
        registry.add({ name: "work", sessionName: "work", projectDir: join(root, "work") });
    }, 30_000);

    beforeEach(() => {
      if (!names().includes("work"))
        tmux("new-session", "-d", "-s", "work", "-c", join(root, "work"), "exec cat");
      if (names().includes("idle")) tmux("kill-session", "-t", "=idle:");
    });

    afterEach(() => {
      for (const file of Object.values(freezeAt)) rmSync(file, { force: true });
      goOn();
    });

    afterAll(async () => {
      await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
      spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" });
      _setDefaultWorkspaceRegistryForTests(null);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    describe.each([
      ["room", async () => {}],
      ["no room", fillQueue],
    ])("whose queue has %s", (_, fill) => {
      it.each(ACTIONS)("%s %j does nothing and says why", async (path, body) => {
        const before = sessions();
        const done = [called("new-session"), called("kill-session")];
        freeze();
        await fill();
        const answer = await besideOthers(post(path, body));
        goOn();
        if (path.includes("/action/")) {
          const message = expect.stringMatching(/nobody knows whether session/iu);
          expect(answer.body).toMatchObject({
            ok: false,
            error: { code: "workspace_unavailable", message },
          });
        } else expect(answer).toMatchObject({ status: 503, body: { code: "tmux-unavailable" } });
        // Also not later, when tmux handles what waited for it.
        await pause(500);
        expect(sessions()).toEqual(before);
        expect([called("new-session"), called("kill-session")]).toEqual(done);
      });
    });

    describe("a new session", () => {
      let count = 0;
      /** A folder and a name that no other test uses. */
      const wanted = (action: string): [path: string, body: object] => {
        const folder = join(root, `new-${(count += 1)}`);
        mkdirSync(folder);
        const body =
          action === "workspace.open"
            ? { projectDir: folder }
            : { displayName: `New ${count}`, cwd: folder };
        return [`/api/v2/action/${action}`, body];
      };
      // The daemon's own updater can start beside it.
      const added = (before: string[]) =>
        sessions().filter((line) => !before.includes(line) && !line.startsWith("_tmux-ide"));
      const unavailable = (message: RegExp) => ({
        ok: false,
        error: { code: "workspace_unavailable", message: expect.stringMatching(message) },
      });

      describe.each(["workspace.open", "workspace.session.create"])("%s", (action) => {
        it.each([
          ["room", async () => {}],
          ["no room", fillQueue],
        ])("starts nothing when the queue has %s, and says so", async (_, fill) => {
          const [path, body] = wanted(action);
          const before = sessions();
          const made = asked("new-session");
          freeze();
          await fill();
          const answer = await besideOthers(post(path, body));
          goOn();
          expect(answer.body).toMatchObject(
            unavailable(/^tmux does not answer, so nothing was started/u),
          );
          await pause(500);
          expect(sessions()).toEqual(before);
          expect(asked("new-session")).toBe(made);
          expect((await post(path, body)).body).toMatchObject({ result: { outcome: "created" } });
          expect(added(before)).toHaveLength(1);
        });

        it.each([
          ["is asked for it", freezeAt.ask, true, "replayed"],
          ["is asked for it", freezeAt.ask, false, "adopted"],
          ["made it", freezeAt.start, false, "adopted"],
          ["has nearly finished it", freezeAt.mark, false, "adopted"],
        ])("makes one when tmux freezes once it %s (%#)", async (_, file, same, outcome) => {
          const [path, body] = wanted(action);
          const before = sessions();
          const made = asked("new-session");
          const operation = randomUUID();
          writeFileSync(file, "");
          thawLater();
          const answer = await besideOthers(post(path, body, operation));
          expect(answer.body).toMatchObject(
            unavailable(/^tmux stopped answering, so nobody knows whether the new session/u),
          );
          rmSync(file);
          goOn();
          const [left] = await vi.waitFor(() => {
            expect(added(before)).toHaveLength(1);
            return added(before);
          });
          // The same request again, or the next click.
          const result = { outcome: action === "workspace.open" ? "reopened" : outcome };
          const again = await post(path, body, same ? operation : undefined);
          expect(again.body).toMatchObject({ ok: true, result });
          expect(added(before)).toEqual([left]);
          expect(asked("new-session")).toBe(made + 1);
          const [name] = left!.split(" ");
          const mark =
            action === "workspace.open" ? "@tmux_ide_workspace_name" : "@tmux_ide_adopted";
          expect(tmux("show-options", "-v", "-t", `=${name}:`, mark)).not.toBe("");
        });
      });
    });

    describe("a new agent or pane", () => {
      let count = 0;
      const catalog = async () => {
        const answer = await fetch(`${handle!.apiBaseUrl}/api/resources/fleet-catalog`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        return (await answer.json()) as {
          catalogRevision: string;
          sessions: { sessionId: string; agents: { agentId: string }[] }[];
        };
      };
      const existing = (placement: string) => ({
        ...{ kind: "existing-session", placement, cwd: root, inheritTargetCwd: false },
        fleetSessionId: fleetSessionIdForName("loose"),
        targetSemanticPaneId: placement === "window" ? null : "pane.loose",
      });
      const wanted: Record<string, () => Promise<[path: string, body: object]>> = {
        "an agent in a new session": async () => [
          "/api/v2/action/fleet.agent.provision",
          { target: { kind: "new-session", displayName: `Agent ${(count += 1)}`, cwd: root } },
        ],
        "an agent in a window": async () => [
          "/api/v2/action/fleet.agent.provision",
          { target: existing("window") },
        ],
        "an agent in a split": async () => [
          "/api/v2/action/fleet.agent.provision",
          { target: existing("split-h") },
        ],
        "a window": async () => [
          "/api/v2/action/workspace.pane.create",
          { workspaceName: "loose", kind: "terminal", displayTitle: `Pane ${(count += 1)}` },
        ],
        "a split": async () => [
          "/api/v2/action/workspace.pane.create",
          {
            ...{ workspaceName: "loose", kind: "terminal", displayTitle: `Pane ${(count += 1)}` },
            placement: {
              ...{ kind: "split", direction: "right", targetSemanticPaneId: "pane.loose" },
            },
          },
        ],
      };
      const prepared = async (what: string) => {
        const [path, body] = await wanted[what]!();
        if (!path.endsWith("provision")) return { path, body: async () => body };
        const agent = { command: "sleep 600", harness: "claude", displayTitle: `Agent ${count}` };
        const revision = async () => (await catalog()).catalogRevision;
        const first = await revision();
        let asked = false;
        // Somebody who asks again has looked again.
        const next = async () => {
          const expectedCatalogRevision = asked ? await revision() : first;
          asked = true;
          return { ...body, ...agent, expectedCatalogRevision };
        };
        return { path, body: next };
      };
      const all = () =>
        tmux("list-panes", "-a", "-F", "#{session_name} #{pane_id}")
          .split("\n")
          .filter((line) => !line.startsWith("_tmux-ide"));
      const made = () => asked("new-window") + asked("split-window") + asked("new-session");

      beforeAll(() => {
        tmux("resize-window", "-t", "=loose:", "-x", "400", "-y", "50");
        tmux("set-option", "-t", "=loose:", "@tmux_ide_adopted", "1");
        const pane = tmux("display-message", "-p", "-t", "=loose:", "#{pane_id}");
        tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.loose");
        const registry = getDefaultWorkspaceRegistry();
        if (!registry.has("loose"))
          registry.add({ name: "loose", sessionName: "loose", projectDir: join(root, "loose") });
      });

      describe.each(Object.keys(wanted))("%s", (what) => {
        it.each([
          ["room", async () => {}],
          ["no room", fillQueue],
        ])("isn't made when the queue has %s, and the answer says so", async (_, fill) => {
          const { path, body } = await prepared(what);
          const [before, count, first] = [all(), made(), await body()];
          freeze();
          await fill();
          const answer = await besideOthers(post(path, first));
          goOn();
          expect(answer.body).toMatchObject({
            ok: false,
            error: {
              code: "workspace_unavailable",
              message: expect.stringMatching(/^tmux does not answer, so nothing was started/u),
            },
          });
          await pause(500);
          expect(all()).toEqual(before);
          expect(made()).toBe(count);
        });

        it.each([
          ["is asked for it", freezeAt.ask],
          ["made it", freezeAt.start],
        ])("is made once when tmux freezes once it %s", async (_, file) => {
          const { path, body } = await prepared(what);
          const [before, count, first] = [all(), made(), await body()];
          writeFileSync(file, "");
          thawLater();
          const operation = randomUUID();
          const answer = await besideOthers(post(path, first, operation));
          expect(answer.body).toMatchObject({
            ok: false,
            error: {
              code: "workspace_unavailable",
              message: expect.stringMatching(
                /^tmux stopped answering, so nobody knows whether the (agent was started|new pane)/u,
              ),
            },
          });
          rmSync(file);
          goOn();
          const added = () => all().filter((line) => !before.includes(line));
          const left = await vi.waitFor(() => {
            expect(added()).toHaveLength(1);
            return added();
          });
          // Another request gets an agent, but a terminal only its own.
          const next = path.endsWith("provision") ? randomUUID() : operation;
          const again = await post(path, await body(), next);
          expect(again.body).toMatchObject({ ok: true, result: { outcome: "created" } });
          expect(added()).toEqual(left);
          expect(made()).toBe(count + 1);
          const [, pane] = left[0]!.split(" ");
          expect(tmux("show-options", "-pqv", "-t", pane!, "@tmux_ide_unfinished")).toBe("");
          expect(tmux("show-options", "-pqv", "-t", pane!, "@tmux_ide_pane_id")).not.toBe("");
          tmux("kill-pane", "-t", pane!);
        });
      });

      it.each(["stop", "restart", "kill"])(
        "lets an agent be when it can't %s it",
        async (mutation) => {
          const { path, body } = await prepared("an agent in a window");
          expect((await post(path, await body())).body).toMatchObject({ ok: true });
          const { catalogRevision, sessions } = await catalog();
          const { sessionId, agents } = sessions.find(
            (session) => session.sessionId === fleetSessionIdForName("loose"),
          )!;
          const before = tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_pid}");
          freeze();
          const answer = await besideOthers(
            post("/api/v2/action/fleet.agent.mutate", {
              ...{ fleetSessionId: sessionId, agentId: agents.at(-1)!.agentId, mutation },
              expectedCatalogRevision: catalogRevision,
            }),
          );
          goOn();
          expect(answer.body).toMatchObject({
            ok: false,
            error: {
              code: "workspace_unavailable",
              message: expect.stringMatching(/^tmux doesn't say/u),
            },
          });
          await pause(500);
          expect(tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_pid}")).toBe(before);
        },
      );
    });

    it.each([
      ["/api/project/work/stop", { status: 409, body: { code: "outcome-unknown" } }],
      [
        "/api/v2/action/project.stop",
        { status: 200, body: { ok: false, error: { code: "outcome_unknown" } } },
      ],
    ])("%s says that nobody knows when tmux freezes at the end", async (path, expected) => {
      const before = called("kill-session");
      writeFileSync(freezeAt.end, "");
      thawLater();
      const answer = await besideOthers(post(path, { name: "work" }));
      expect(answer).toMatchObject(expected);
      expect(JSON.stringify(answer.body)).toMatch(/Nobody knows whether session .*work/u);
      goOn();
      await pause(500);
      // tmux may have ended it or not. The daemon doesn't ask for it again.
      expect(called("kill-session")).toBe(before + 1);
      expect(names()).toContain("loose");
    });

    // macOS deletes it when the disk is nearly full (#1259).
    it.skipIf(process.platform !== "darwin")(
      "doesn't call a session gone when only the socket file is",
      async () => {
        const away = join(root, "away");
        renameSync(socket, away);
        try {
          for (const action of ["project.stop", "project.launch"]) {
            const { body } = await post(`/api/v2/action/${action}`, { name: "work" });
            expect(body).toMatchObject({
              ok: false,
              error: {
                code: "workspace_unavailable",
                message: expect.stringContaining(`kill -USR1 ${serverPid}`),
              },
            });
          }
          expect(existsSync(socket)).toBe(false);
        } finally {
          renameSync(away, socket);
        }
        expect(names()).toContain("work");
      },
    );

    describe("typing into a pane", () => {
      const typed = join(root, "typed");
      let pane = "";
      /** A pane whose program, by this name, keeps what it reads. */
      const record = (name: string) => {
        const program = join(root, name);
        if (!existsSync(program)) {
          // On Linux `cat` can be one program with many names, which refuses a new one.
          copyFileSync(process.platform === "darwin" ? "/bin/cat" : "/bin/sh", program);
          // macOS ends a copy of its own programs that still has their signature.
          if (process.platform === "darwin")
            execFileSync("/usr/bin/codesign", ["-f", "-s", "-", program], { stdio: "ignore" });
        }
        writeFileSync(typed, "");
        const copy = `-c 'while IFS= read -r line; do printf "%s\\n" "$line"; done'`;
        const args = process.platform === "darwin" ? "" : copy;
        const command = `exec '${program}' ${args} > '${typed}'`;
        pane = tmux("new-window", "-P", "-F", "#{pane_id}", "-t", "=work:", command);
      };
      const read = () => readFileSync(typed, "utf8");

      it.each([
        ["inject", "text", freezeAt.text],
        ["inject", "Enter", freezeAt.enter],
        ["send", "text", freezeAt.text],
        ["send", "Enter", freezeAt.enter],
      ])("/%s types once when tmux freezes before the %s", async (route, what, file) => {
        record("other");
        const before = called("send-keys");
        writeFileSync(file, "");
        thawLater();
        const body = { paneId: pane, target: pane, text: "once", message: "once", sendEnter: true };
        const answer = await besideOthers(post(`/api/project/work/${route}`, body));
        expect(answer).toMatchObject({ status: 409, body: { code: "outcome-unknown" } });
        expect(answer.body.error).toMatch(
          new RegExp(`isn't known whether (the )?${what} arrived`, "u"),
        );
        rmSync(file);
        goOn();
        await pause(500);
        expect(called("send-keys")).toBe(before + (what === "text" ? 1 : 2));
        // It may still have arrived, but then once. The next one arrives whole.
        tmux("send-keys", "-t", pane, "Enter");
        expect(
          await post("/api/project/work/send", { target: pane, message: "next" }),
        ).toMatchObject({
          status: 200,
        });
        await vi.waitFor(() => expect(read()).toMatch(/^(once)?\n+next\n$/u));
      });

      it("types for clients that send a message and leave at once", async () => {
        record("other");
        const { hostname, port } = new URL(handle!.apiBaseUrl);
        for (const [message, leave] of [
          ["closed", (client: Socket) => client.destroySoon()],
          ["half", (client: Socket) => client.end()],
        ] as const) {
          const body = JSON.stringify({ target: pane, message });
          const client = createConnection({ host: hostname, port: Number(port) });
          client.on("error", () => undefined).resume();
          client.write(
            `POST /api/project/work/send HTTP/1.1\r\nHost: ${hostname}:${port}\r\n` +
              `Authorization: Bearer ${ownerToken}\r\nContent-Type: application/json\r\n` +
              `Content-Length: ${body.length}\r\n\r\n${body}`,
            () => leave(client),
          );
          await vi.waitFor(() => expect(read()).toContain(`${message}\n`), { timeout: 5_000 });
        }
        expect(read()).toBe("closed\nhalf\n");
      });

      it("keeps two long messages to an agent whole and in order, and answers others", async () => {
        record("claude");
        const [one, two] = ["1", "2"].map((digit) => digit.repeat(250));
        const send = (message: string) => post("/api/project/work/send", { target: pane, message });
        const answers = await besideOthers(
          Promise.all([send(one!), pause(100).then(() => send(two!))]),
        );
        for (const answer of answers)
          expect(answer).toMatchObject({ status: 200, body: { ok: true, busyStatus: "agent" } });
        await vi.waitFor(() => expect(read()).toBe(`${one}\n\n${two}\n\n`));
      });
    });

    it("makes no second session after a launch that was cut off halfway", async () => {
      writeFileSync(freezeAt.start, "");
      thawLater();
      const first = await besideOthers(post("/api/v2/action/project.launch", { name: "idle" }));
      expect(first.body).toMatchObject({ ok: false, error: { code: "launch_failed" } });
      expect(existsSync(freezeAt.start)).toBe(true);
      rmSync(freezeAt.start);
      goOn();
      const left = await vi.waitFor(() => {
        const found = sessions().filter((line) => line.startsWith("idle "));
        expect(found).toHaveLength(1);
        return found;
      });
      const made = called("new-session");
      const next = await post("/api/v2/action/project.launch", { name: "idle" });
      expect(next.body).toMatchObject({
        ok: true,
        result: { sessionName: "idle", started: false },
      });
      expect(called("new-session")).toBe(made);
      expect(sessions().filter((line) => line.startsWith("idle"))).toEqual(left);
    });

    it("launches where no tmux is on the PATH, with and without the first cards (#1258)", async () => {
      const bin = join(root, "bin");
      mkdirSync(bin);
      // By name: a system folder can have a link that leads nowhere.
      const linked = new Set(["tmux"]);
      for (const folder of ["/bin", "/usr/bin"])
        for (const name of readdirSync(folder)) {
          if (linked.has(name)) continue;
          symlinkSync(join(folder, name), join(bin, name));
          linked.add(name);
        }
      // The second card is for people who have it.
      if (!linked.has("claude")) symlinkSync("/bin/sh", join(bin, "claude"));
      for (const marker of ["welcomed", "integration-offered"])
        rmSync(join(root, "home", marker), { force: true });
      const path = process.env.PATH;
      process.env.PATH = bin;
      try {
        for (const cards of [2, 0]) {
          const before = called("-N display-popup");
          const answer = await post("/api/v2/action/project.launch", { name: "idle" });
          expect(answer.body).toMatchObject({ ok: true, result: { started: true } });
          await vi.waitFor(() => expect(called("-N display-popup") - before).toBe(cards));
          tmux("kill-session", "-t", "=idle:");
        }
      } finally {
        process.env.PATH = path;
      }
    });
  });
