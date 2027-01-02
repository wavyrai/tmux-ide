import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReport } from "../agent-explain.ts";
import { invokingPaneCredential } from "../automation.ts";
import { doctor } from "../doctor.ts";
import { ls } from "../ls.ts";
import { assignPaneTeam } from "../pane-team.ts";
import { cliPaneSourceCredential, cliSourceSemanticPaneId } from "../send.ts";
import { createStatusTracker } from "../tui/detect/classify.ts";
import { listAdoptedSessions, listDrawnSessions } from "../tui/chrome/updater.ts";
import { listTeamProjects } from "../tui/team/projects.ts";
import { listTeamSessions } from "../tui/team/sessions.ts";
import { waitForAgentStatus } from "../tui/team/wait.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

/** Lists of sessions are empty only when no server runs (#1244), and come from one server (#1198). */
describe.skipIf(!hasTmux).sequential("a list of sessions", () => {
  vi.setConfig({ testTimeout: 60_000 });
  let root = "";
  let paused = 0;
  let printed: string[] = [];
  const at = (name: string, ...args: string[]) =>
    execFileSync("tmux", ["-S", join(root, name), "-f", "/dev/null", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  beforeEach(() => {
    root = mkdtempSync("/tmp/tmux-ide-lists-");
    for (const name of ["one", "two"]) {
      at(name, "new-session", "-d", "-s", `on-${name}`, "cat");
      at(name, "set-option", "-t", `=on-${name}:`, "@tmux_ide_adopted", "1");
      at(name, "set-option", "-p", "-t", `=on-${name}:`, "@tmux_ide_pane_id", `pane.${name}`);
      at(name, "set-option", "-p", "-t", `=on-${name}:`, CREDENTIAL, name[0]!.repeat(43));
    }
    vi.stubEnv("TMUX", `${join(root, "one")},1,0`);
    vi.stubEnv("TMUX_PANE", "%0");
    vi.stubEnv("TMUX_IDE_REGISTRY_DIR", join(root, "registry"));
    printed = [];
    vi.spyOn(console, "log").mockImplementation((text) => void printed.push(String(text)));
  });
  afterEach(() => {
    if (paused) sendSignal(paused, "SIGCONT");
    paused = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (existsSync(join(root, "one"))) chmodSync(join(root, "one"), 0o700);
    for (const name of ["one", "two"])
      spawnSync("tmux", ["-S", join(root, name), "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });
  const CREDENTIAL = "@tmux_ide_source_credential_v1";

  const names = {
    ls: async () => {
      await ls({ json: true });
      return (JSON.parse(printed.at(-1)!) as { sessions: { name: string }[] }).sessions.map(
        ({ name }) => name,
      );
    },
    "the team list": () => listTeamSessions(createStatusTracker()).map(({ name }) => name),
    "the team screen": () =>
      listTeamProjects(createStatusTracker()).flatMap(({ sessions }) =>
        sessions.map(({ name }) => name),
      ),
    "the updater": () => listAdoptedSessions(),
  };
  const lists = Object.entries(names) as [string, () => string[] | Promise<string[]>][];

  it.each(lists)("has the server around the command, and only that: %s", async (_, list) => {
    expect(await list()).toEqual(["on-one"]);
    vi.stubEnv("TMUX", `${join(root, "two")},1,0`);
    expect(await list()).toEqual(["on-two"]);
  });

  it.each(lists)("is empty when no server runs: %s", async (_, list) => {
    at("one", "kill-server");
    expect(await list()).toEqual([]);
  });

  it.each([...lists, ["the drawn sessions", listDrawnSessions] as (typeof lists)[number]])(
    "is not shown as empty when the socket can't be read, or tmux is frozen: %s",
    async (_, list) => {
      const pid = Number(at("one", "display-message", "-p", "#{pid}"));
      if (process.getuid?.() !== 0) {
        chmodSync(join(root, "one"), 0o000);
        await expect((async () => list())()).rejects.toThrow("Permission denied");
        chmodSync(join(root, "one"), 0o700);
      }
      sendSignal(pid, "SIGSTOP");
      paused = pid;
      await expect((async () => list())()).rejects.toMatchObject({ code: "TMUX_TIMEOUT" });
      expect(printed).toEqual([]);
    },
  );

  it("is read in the C locale as well", async () => {
    // With $TMUX set, tmux takes the terminal for UTF-8 by itself.
    vi.stubEnv("TMUX", undefined);
    vi.stubEnv("TMUX_TMPDIR", root);
    vi.stubEnv("LC_ALL", "C");
    const plain = (...args: string[]) =>
      execFileSync("tmux", ["-f", "/dev/null", ...args], { stdio: "ignore" });
    plain("new-session", "-d", "-s", "wörk", "cat");
    try {
      const registry = new WorkspaceRegistry({ dir: join(root, "registry-c") });
      expect(await registry.load()).toMatchObject({ sessions: ["wörk"] });
      expect(await names["the team list"]()).toEqual(["wörk"]);
    } finally {
      plain("kill-server");
    }
  });

  it("goes with a doctor that knows the features of a tmux, running or not", async () => {
    const executable = execFileSync("which", ["tmux"], { encoding: "utf8" }).trim();
    vi.stubEnv("TMUX_IDE_TMUX_BIN", executable);
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const features = async () => {
      await doctor({ json: true });
      return /(?:bundled|stock) tmux: \w+ features/u.exec(printed.join("\n"))?.[0];
    };
    const running = await features();
    expect(running).toBeDefined();
    at("one", "kill-server");
    printed = [];
    expect(await features()).toBe(running);
    // It started none in its place.
    expect(() => at("one", "-N", "list-sessions")).toThrow();
  });

  it("is asked for again while a command waits for an agent", async () => {
    let asked = 0;
    const listSessions = () => {
      asked += 1;
      if (asked === 1) throw new Error("no answer");
      return [{ name: "a", status: "idle" }] as never;
    };
    const sleep = async () => {};
    expect(await waitForAgentStatus("a", "idle", { listSessions, sleep })).toMatchObject({
      ok: true,
    });
  });

  it("and what else a command reads or sets is on that server too", async () => {
    for (const name of ["one", "two"]) {
      vi.stubEnv("TMUX", `${join(root, name)},1,0`);
      expect(cliSourceSemanticPaneId(`on-${name}`)).toBe(`pane.${name}`);
      expect(cliPaneSourceCredential()).toBe(name[0]!.repeat(43));
      expect(invokingPaneCredential()).toBe(name[0]!.repeat(43));
      expect(buildReport("%0").pane).toMatchObject({ id: "%0" });
      const registry = new WorkspaceRegistry({ dir: join(root, `registry-${name}`) });
      expect(await registry.load()).toMatchObject({ sessions: [`on-${name}`] });
    }
    // Still around server two; the team goes to the one that is named.
    const team = (name: string) => at(name, "show-options", "-pqv", "-t", "%0", "@tmux_ide_team");
    assignPaneTeam({ paneId: "%0", name: "A", socketPath: join(root, "one") });
    expect([team("one") !== "", team("two")]).toEqual([true, ""]);
    assignPaneTeam({ paneId: "%0", name: "B" });
    expect(team("two")).not.toBe("");
  });
});
