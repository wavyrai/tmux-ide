import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTmuxProcessCounter } from "../../test-support/tmux-process-counter.ts";
import { tmuxCommandLine } from "./tmux-command-line.ts";
import {
  createServerGenerationFencedTmuxAsyncRunner,
  fenceNativeTmuxCommand,
} from "./tmux-server-generation-runner.ts";
import { createNativeTmuxServerCatalog } from "./tmux-server-owner.ts";
import { createNativeTmuxSessionOpener } from "./tmux-server-session-open.ts";
import {
  TMUX_SETTING_BATCH_BYTES,
  tmuxSettingBatches,
  type TmuxSetting,
} from "./tmux-setting-batches.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

const found = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const HOSTILE = [
  "it's \"quoted\" `back` \\ slash \\' \\\\",
  "; kill-server ;",
  ";",
  "ends with;",
  "ends with\\;",
  "#{pid} #(touch x) #[fg=red] ## # comment",
  "$HOME ${HOME} ~ ~/x %1 %if { } {",
  "line one\n  indented\n# not a comment\n\nlast\n#{pid}",
  "carriage\rreturn",
  "\ttabs\tinside\t",
  "-t",
  "ünïcödé 漢字 🙂 e\u0301",
  "%if",
  "~",
  "",
];

describe.skipIf(!found).sequential("setting batches on a real tmux", () => {
  const root = realpathSync(mkdtempSync("/tmp/tmux-batch-"));
  const tmux = realpathSync(found);
  const socket = join(root, "s");
  const run = (...args: string[]) =>
    execFileSync(tmux, ["-u", "-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).replace(/\n$/u, "");
  const counter = createTmuxProcessCounter(root, tmux);
  const project = join(root, 'it\'s; a #{pid} "dir" ü');
  mkdirSync(project);
  const newSession = (name: string, panes: number) => {
    const id = run(
      ...["new-session", "-d", "-P", "-F", "#{session_id}", "-x", "200", "-y", "200"],
      // tmux expands formats in a new session's name and directory.
      ...["-s", name.replaceAll("#", "##"), "-c", project.replaceAll("#", "##"), "exec sleep 600"],
    );
    for (let i = 1; i < panes; i += 1)
      run(
        "split-window",
        "-d",
        "-t",
        id,
        "exec sleep 600",
        ";",
        "select-layout",
        "-t",
        id,
        "tiled",
      );
    return { id, panes: run("list-panes", "-t", id, "-F", "#{pane_id}").split("\n") };
  };
  const server = () => {
    const [pid, startTime] = run("display-message", "-p", "#{pid} #{start_time}").split(" ");
    return { pid: pid!, startTime: startTime! };
  };
  const guarded = () =>
    createServerGenerationFencedTmuxAsyncRunner(
      { executablePath: counter.executable, socketSelector: { kind: "path", path: socket } },
      server(),
    );
  const option = (pane: string, name: string) => run("show-options", "-pqv", "-t", pane, name);
  const opener = async (runner = guarded()) => {
    const registry = new WorkspaceRegistry({
      dir: join(root, randomUUID()),
      listSessions: () => [],
    });
    const catalog = createNativeTmuxServerCatalog(registry, guarded());
    const sessions = await catalog();
    const opens = createNativeTmuxSessionOpener({
      generation: randomUUID(),
      registry,
      assertOpen: () => undefined,
      run: runner,
    });
    return {
      registry,
      open: (name: string) =>
        opens.openSession(sessions.find((row) => row.sessionName === name)!.liveSessionId),
    };
  };
  afterAll(() => {
    spawnSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });

  it("stores hostile values exactly, through the server guard", async () => {
    const { id, panes } = newSession("values", 1);
    const settings = HOSTILE.map((value, i): TmuxSetting[] => [
      { scope: "pane", target: panes[0]!, option: `@h${i}`, value },
    ]);
    settings.push([{ scope: "session", target: id, option: "@s", value: HOSTILE[0]! }]);
    const commands = tmuxSettingBatches(settings);
    expect(commands).toHaveLength(1);
    await guarded()(commands[0]!);
    expect(HOSTILE.map((_, i) => option(panes[0]!, `@h${i}`))).toEqual(HOSTILE);
    expect(run("show-options", "-qv", "-t", id, "@s")).toBe(HOSTILE[0]);
  });

  it("fills a command to the limit without tmux refusing it", async () => {
    const { id, panes } = newSession("full", 1);
    const settings = Array.from({ length: 700 }, (_, i): TmuxSetting[] => [
      {
        scope: "pane",
        target: panes[0]!,
        option: `@f${i}`,
        value: i % 9 ? "it's 漢" : "'".repeat(40),
      },
    ]);
    const commands = tmuxSettingBatches(settings);
    const longest = Math.max(
      ...commands.map((command) =>
        Buffer.byteLength(fenceNativeTmuxCommand(command, server()).argv[3]!, "utf8"),
      ),
    );
    expect(longest).toBeGreaterThan(TMUX_SETTING_BATCH_BYTES / 4);
    // The session guard of an open quotes the script once more.
    for (const command of commands)
      await guarded()([
        ...["if-shell", "-t", id, "-F", `#{==:#{session_id},${id}}`],
        tmuxCommandLine(command),
      ]);
    expect(option(panes[0]!, "@f699")).toBe("it's 漢");
    expect(option(panes[0]!, "@f0")).toBe("'".repeat(40));
  });

  it("opens a session whose name, directory and agent label are hostile", async () => {
    const name = 'it\'s; "#{pid}" $HOME ü';
    const { id, panes } = newSession(name, 2);
    const label = 'Bob\'s; #{pid} "漢" \\ $HOME;';
    // In argv form tmux takes a trailing ";" for a separator unless it is escaped.
    run("set-option", "-p", "-t", panes[0]!, "@agent_display_name", label.replace(/;$/u, "\\;"));
    run(
      "set-option",
      "-p",
      "-t",
      panes[0]!,
      "@agent_state",
      `working:${Math.floor(Date.now() / 1000)}`,
    );
    const { open, registry } = await opener();
    const { workspaceName } = await open(name);
    expect(registry.get(workspaceName)).toMatchObject({ sessionName: name, projectDir: project });
    expect(option(panes[0]!, "@ide_name")).toBe(label);
    expect(option(panes[1]!, "@ide_name")).toBe("Terminal");
    expect(run("show-options", "-qv", "-t", id, "@tmux_ide_workspace_promoted_v1")).toBe("1");
    expect(run("show-options", "-qv", "-t", id, "@tmux_ide_adopted")).toBe("1");
  });

  it("stops at a pane that closed after the scan, and the next open finishes the rest", async () => {
    const { id, panes } = newSession("closing", 5);
    let closed = false;
    const native = guarded();
    const { open, registry } = await opener(async (args, signal, options) => {
      if (!closed && args.some((arg) => arg.includes("@tmux_ide_pane_id pane.promoted"))) {
        closed = true;
        run("kill-pane", "-t", panes[2]!);
      }
      return native(args, signal, options);
    });
    const workspaces = () => registry.list().filter((entry) => !registry.isVolatile(entry.name));
    await expect(open("closing")).rejects.toMatchObject({ code: "stamp_failed" });
    const stamps = () =>
      panes.map((pane) => (pane === panes[2] ? null : option(pane, "@tmux_ide_pane_id")));
    const first = stamps();
    expect(first.map((stamp) => (stamp && stamp !== "" ? "set" : stamp))).toEqual([
      ...["set", "set", null, "", ""],
    ]);
    // A half-stamped session is never marked or registered.
    expect(run("show-options", "-qv", "-t", id, "@tmux_ide_workspace_promoted_v1")).toBe("");
    expect(workspaces()).toHaveLength(0);
    await open("closing");
    const second = stamps();
    expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
    expect(second.slice(3).every(Boolean)).toBe(true);
    expect(panes.filter((_, i) => i !== 2).map((pane) => option(pane, "@ide_type"))).toEqual(
      Array(4).fill("shell"),
    );
    expect(workspaces()).toHaveLength(1);
  });

  it("writes nothing to a session that replaced the one that was opened", async () => {
    newSession("replaced", 1);
    const native = guarded();
    let replacement = "";
    const { open } = await opener(async (args, signal, options) => {
      if (!replacement && args.some((arg) => arg.includes("@tmux_ide_pane_id pane.promoted"))) {
        run("kill-session", "-t", "replaced");
        replacement = newSession("replaced", 1).panes[0]!;
      }
      return native(args, signal, options);
    });
    await expect(open("replaced")).rejects.toThrow();
    expect(run("show-options", "-p", "-t", replacement)).toBe("");
  });

  it("answers concurrent opens of one session once", async () => {
    const { panes } = newSession("twice", 3);
    const { open } = await opener();
    const { result, processes } = await counter.during(() =>
      Promise.all([open("twice"), open("twice"), open("twice")]),
    );
    expect(new Set(result.map((entry) => entry.workspaceName)).size).toBe(1);
    expect(processes.filter((line) => line.includes("pane.promoted"))).toHaveLength(1);
    expect(new Set(panes.map((pane) => option(pane, "@tmux_ide_pane_id"))).size).toBe(3);
  });
});
