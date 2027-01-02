/**
 * tmux stops answering at any point while the daemon makes an agent or a pane
 * (#1238). Whether tmux did the last thing or not: the next request finds what
 * is there and finishes it, and there is never a second one.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyTmuxError, TmuxError } from "@tmux-ide/tmux-bridge";
import type { FleetAgentProvisionArguments } from "@tmux-ide/contracts";
import { readAdoptedFleetAsync } from "../../command-center/discovery.ts";
import {
  fleetAgentIdForPane,
  fleetCatalogRevisionForFacts,
  fleetSessionIdForName,
} from "../../command-center/resources/fleet-catalog.ts";
import { TmuxReadStopped } from "../bounded-tmux-read.ts";
import { FleetLifecycleAuthority } from "../fleet-lifecycle-authority.ts";
import { WorkspacePaneCreationAuthority } from "../workspace-pane-creation.ts";
import { WorkspaceRegistry } from "../workspace-registry.ts";

const executable = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
const GENERATION = randomUUID();

describe.skipIf(!executable)("tmux that stops answering", { timeout: 120_000 }, () => {
  let root: string;
  let registry: WorkspaceRegistry;
  /** The number of the command that gets no answer, and whether tmux still does it. */
  let silentAt = 0;
  let does = true;
  /** The command that tmux never hears, or that tmux itself turns down. */
  let fails: { code: string; when: (line: string) => boolean } | null = null;
  let asked = 0;
  let sent: (readonly string[])[] = [];

  const tmux = (...args: string[]) =>
    execFileSync(executable, ["-S", join(root, "s"), "-f", "/dev/null", ...args], {
      cwd: root,
      // A restarted agent is the program of this name: not the real one.
      env: {
        ...process.env,
        TMUX: "",
        HOME: root,
        SHELL: "/bin/sh",
        PATH: `${root}/bin:/usr/bin:/bin`,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).replace(/\n+$/u, "");
  const run = async (args: readonly string[]): Promise<string> => {
    asked += 1;
    sent.push(args);
    const silent = asked === silentAt;
    if (fails?.when(args.join(" "))) throw new TmuxError("not now", fails.code);
    if (silent && !does) throw Object.assign(new TmuxReadStopped(), { stdout: "", stderr: "" });
    try {
      const output = tmux(...args);
      if (!silent) return output;
    } catch (error) {
      throw classifyTmuxError(error);
    }
    throw Object.assign(new TmuxReadStopped(), { stdout: "", stderr: "" });
  };
  let unseen = (): boolean => false;
  const fleet = async () =>
    unseen() ? null : readAdoptedFleetAsync(registry, async (args) => tmux(...args));
  const agents = () =>
    new FleetLifecycleAuthority({
      ...{
        daemonInstanceId: GENERATION,
        productVersion: "test",
        startedAt: "2027-01-01T00:00:00Z",
      },
      ...{ registry, runTmux: run, readFleet: fleet, ensureChromeUpdater: false },
    });
  const panes = () =>
    new WorkspacePaneCreationAuthority({
      ...{ daemonInstanceId: GENERATION, registry, io: { runTmux: run } },
    });
  const listed = (format = "#{pane_id}") => tmux("list-panes", "-a", "-F", format).split("\n");
  const option = (pane: string, name: string) => tmux("show-options", "-pqv", "-t", pane, name);

  beforeEach(() => {
    root = realpathSync(mkdtempSync("/tmp/tmi-unans-"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "claude"), "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
    registry = new WorkspaceRegistry({ dir: join(root, "registry"), listSessions: () => [] });
    registry.add({ name: "work", sessionName: "work", projectDir: root });
    for (const session of ["work", "other"]) {
      tmux("new-session", "-d", "-x", "200", "-y", "60", "-s", session, "exec cat");
      tmux("split-window", "-d", "-t", `=${session}:`, "exec cat");
      tmux("set-option", "-t", `=${session}:`, "@tmux_ide_adopted", "1");
    }
    // Two panes each, and the one to split isn't the one in use.
    tmux("set-option", "-p", "-t", "%1", "@tmux_ide_pane_id", "pane.editor");
    [silentAt, asked, sent] = [0, 0, []];
    does = true;
    fails = null;
    unseen = () => false;
  });
  afterEach(() => {
    spawnSync(executable, ["-S", join(root, "s"), "kill-server"], { env: { PATH: "/usr/bin" } });
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const provision = async (
    authority: FleetLifecycleAuthority,
    kind: string,
    operation: string = randomUUID(),
  ) => {
    const target: FleetAgentProvisionArguments["target"] =
      kind === "session"
        ? { kind: "new-session", displayName: "Review", cwd: root }
        : {
            ...{ kind: "existing-session", fleetSessionId: fleetSessionIdForName("work") },
            placement: kind as "window" | "split-h",
            ...{ targetSemanticPaneId: "pane.editor", cwd: root, inheritTargetCwd: false },
          };
    return authority.provisionAgent(operation, GENERATION, {
      expectedCatalogRevision: fleetCatalogRevisionForFacts((await fleet())!),
      ...{ command: "sleep 600", harness: "claude", displayTitle: "Claude", target },
    });
  };
  const create = (
    authority: WorkspacePaneCreationAuthority,
    kind: string,
    operationId: string = randomUUID(),
  ) =>
    authority.create({
      ...{ operationId, expectedDaemonInstanceId: GENERATION },
      intent: {
        ...{ kind: "terminal", workspaceName: "work" },
        ...(kind === "split" && {
          placement: { kind, direction: "right", targetSemanticPaneId: "pane.editor" },
        }),
      },
    });

  type Ask = (kind: string, operation?: string) => Promise<{ outcome: string }>;
  const makers: readonly [string, string, () => Ask][] = [
    ...["session", "window", "split-h"].map((kind): [string, string, () => Ask] => [
      "agent",
      kind,
      () => {
        const authority = agents();
        return (given, operation) => provision(authority, given, operation);
      },
    ]),
    ...["window", "split"].map((kind): [string, string, () => Ask] => [
      "pane",
      kind,
      () => {
        const authority = panes();
        return (given, operation) => create(authority, given, operation);
      },
    ]),
  ];
  const agentMakers = makers.filter(([what]) => what === "agent");
  const newPanes = (before: readonly string[]) => listed().filter((pane) => !before.includes(pane));
  /** Everything about a pane that a later request could change. */
  const looks = (pane: string) =>
    tmux(
      "display-message",
      "-p",
      "-t",
      pane,
      "#{pane_pid} #{pane_title} #{?automatic-rename,,#{window_name}}",
    ) + tmux("show-options", "-p", "-t", pane);
  const close = (before: readonly string[]) => {
    for (const pane of newPanes(before)) tmux("kill-pane", "-t", pane);
    for (const { name } of registry.list()) if (name !== "work") registry.remove(name);
  };

  it.each(makers)("never makes a second %s (%s), wherever it stops", async (what, kind, maker) => {
    const before = listed();
    await maker()(kind);
    const commands = asked;
    expect(commands).toBeGreaterThan(5);
    close(before);
    for (const [done, same] of [
      [true, false],
      [false, false],
      [true, true],
    ] as const)
      for (let at = 1; at <= commands; at += 1) {
        const ask = maker();
        const operation = randomUUID();
        [silentAt, asked, sent, does] = [at, 0, [], done];
        const failure = await ask(kind, operation).catch((error: Error) => error);
        const where = `${at} (${done ? "done" : "not done"}): ${sent.at(-1)!.join(" ").slice(0, 120)}`;
        expect(asked, where).toBe(at);
        // It stops asking at once, and says what is certain.
        const begun = sent.some((args) => / -P /u.test(args.join(" ")));
        expect((failure as Error).message, where).toMatch(
          begun ? /nobody knows whether the/u : /^tmux does not answer, so nothing was started/u,
        );
        if (!begun) expect(newPanes(before), where).toEqual([]);
        silentAt = 0;
        // The same request again, or the next click.
        const left = newPanes(before);
        const theirs = left.map(looks);
        const again = await ask(kind, same ? operation : undefined);
        // Somebody can be at work in a terminal by now: only its own request gets it.
        const stays = what === "pane" && !same ? left : [];
        expect(stays.map(looks), where).toEqual(stays.length ? theirs : []);
        const [pane, ...more] = newPanes(before).filter((item) => !stays.includes(item));
        expect(more, where).toEqual([]);
        expect(option(pane!, "@tmux_ide_unfinished"), where).toBe("");
        expect(option(pane!, "@tmux_ide_pane_id"), where).toMatch(/^pane\./u);
        expect(option(pane!, what === "agent" ? "@agent_hint" : "@ide_type"), where).toBe(
          what === "agent" ? "claude" : "shell",
        );
        // As a new one: clients look again only then.
        expect(again.outcome, where).toBe("created");
        // One more request for the same is for one more. A session has its name only once.
        if (kind !== "session") {
          await ask(kind);
          expect(newPanes(before), where).toHaveLength(stays.length + 2);
        }
        close(before);
      }
  });

  it.each(makers)(
    "gives the same one after a restart of the daemon, %s (%s)",
    async (_, kind, maker) => {
      const before = listed();
      const operation = randomUUID();
      await maker()(kind, operation);
      const made = newPanes(before);
      expect(await maker()(kind, operation)).toMatchObject({ outcome: "replayed" });
      expect(newPanes(before)).toEqual(made);
    },
  );

  it.each(agentMakers)(
    "finishes one that an older daemon left, %s (%s)",
    async (_, kind, maker) => {
      const before = listed();
      await maker()(kind);
      const commands = asked;
      close(before);
      // Somewhere after it was made.
      [silentAt, asked] = [commands - 3, 0];
      await expect(maker()(kind)).rejects.toThrow("nobody knows whether the");
      silentAt = 0;
      const [left] = newPanes(before);
      await maker()(kind);
      expect(newPanes(before)).toEqual([left]);
    },
  );

  it.each(makers)("leaves one alone that isn't of just now, %s (%s)", async (what, kind, maker) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      // The time of the mark, of the next request, and whether that gets the pane.
      for (const [made, next, gets] of [
        [now, now + 119_000, what === "agent"],
        [now, now + 121_000, false],
        [now + 5_000, now, false],
        [null, now, false],
      ] as const)
        // Without a restart the daemon itself still knows the time.
        for (const restarted of made === null ? [true] : [false, true]) {
          clock.mockReturnValue(made ?? now);
          const ask = maker();
          const { pane, before, operation } = await unfinished(ask, kind);
          if (made === null) {
            const mark = option(pane, "@tmux_ide_unfinished").split(".")[0]!;
            tmux("set-option", "-p", "-t", pane, "@tmux_ide_unfinished", mark);
          }
          const session = tmux("display-message", "-p", "-t", pane, "#{session_id}");
          if (kind === "session" && !gets) tmux("rename-session", "-t", session, "old");
          clock.mockReturnValue(next);
          const was = looks(pane);
          await (restarted ? maker() : ask)(kind);
          expect(newPanes(before)).toHaveLength(gets ? 1 : 2);
          if (!gets) {
            expect(looks(pane)).toBe(was);
            // Its own request still does, however late.
            const both = newPanes(before);
            await maker()(kind, operation);
            expect(newPanes(before)).toEqual(both);
            expect(option(pane, "@tmux_ide_unfinished")).toBe("");
          }
          close(before);
        }
    } finally {
      clock.mockRestore();
    }
  });

  it.each(makers)("leaves one alone that a person changed, %s (%s)", async (what, kind, maker) => {
    const before = listed();
    const ask = maker();
    const operation = randomUUID();
    await maker()(kind);
    const commands = asked;
    close(before);
    [silentAt, asked] = [commands - 3, 0];
    await expect(ask(kind, operation)).rejects.toThrow("nobody knows whether the");
    silentAt = 0;
    const [theirs] = newPanes(before);
    tmux("set-option", "-p", "-t", theirs!, "@tmux_ide_pane_id", "pane.theirs");
    await expect(ask(kind, operation)).rejects.toMatchObject({
      code: what === "agent" ? "agent_changed" : "pane_resource_changed",
    });
    expect(newPanes(before)).toEqual([theirs]);
    if (kind === "session")
      tmux(
        "rename-session",
        "-t",
        tmux("display-message", "-p", "-t", theirs!, "#{session_id}"),
        "theirs",
      );
    await ask(kind);
    const now = newPanes(before);
    expect(now).toHaveLength(2);
    expect(now).toContain(theirs);
    expect(option(theirs!, "@tmux_ide_pane_id")).toBe("pane.theirs");
  });

  it.each(agentMakers)("counts the time from when it was made, %s (%s)", async (_, kind, maker) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const ask = maker();
      const { pane, before } = await unfinished(ask, kind);
      clock.mockReturnValue(now + 100_000);
      // The next one finds it, and doesn't finish it either.
      await unfinished((...args) => ask(...args), kind).catch(() => undefined);
      fails = null;
      expect(newPanes(before)).toEqual([pane]);
      if (kind === "session")
        tmux(
          ...["rename-session", "-t", tmux("display-message", "-p", "-t", pane, "#{session_id}")],
          "old",
        );
      clock.mockReturnValue(now + 121_000);
      await ask(kind);
      expect(newPanes(before)).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("gives an agent of the pane route to a new request too, for two minutes", async () => {
    const before = listed();
    const maker = () => {
      const authority = new WorkspacePaneCreationAuthority({
        ...{ daemonInstanceId: GENERATION, registry },
        io: {
          runTmux: run,
          resolveHarness: async () => ({
            ...{ id: "claude", label: "Claude", command: ["claude"], environment: {} },
          }),
        },
      });
      return () =>
        authority.create({
          ...{ operationId: randomUUID(), expectedDaemonInstanceId: GENERATION },
          intent: {
            kind: "agent",
            workspaceName: "work",
            harnessProfileId: "claude",
            role: "implementer",
          },
        });
    };
    await maker()();
    const commands = asked;
    close(before);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      for (const [later, count] of [
        [119_000, 1],
        [121_000, 2],
      ] as const)
        for (let back = 0; back < 12; back += 1) {
          clock.mockReturnValue(now);
          const ask = maker();
          [silentAt, asked, sent] = [commands - back, 0, []];
          await expect(ask()).rejects.toMatchObject({ code: "workspace_unavailable" });
          silentAt = 0;
          const where = `${later} ${sent.at(-1)!.join(" ").slice(0, 120)}`;
          expect(newPanes(before), where).toHaveLength(1);
          if (back % 2) {
            // The next one doesn't finish it either. That makes it no younger.
            clock.mockReturnValue(now + 100_000);
            const tag = (line: string) => line.includes(" @agent_hint ");
            fails = { code: "TMUX_UNAVAILABLE", when: tag };
            await ask().catch(() => undefined);
            fails = null;
            expect(newPanes(before), where).toHaveLength(1);
          }
          clock.mockReturnValue(now + later);
          await expect(ask(), where).resolves.toMatchObject({ outcome: "created" });
          expect(newPanes(before), where).toHaveLength(count);
          close(before);
        }
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves an older agent alone whose session still has the name", async () => {
    const { pane, before } = await unfinished((...args) => provision(agents(), ...args), "session");
    const was = looks(pane);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
    let refused: unknown;
    try {
      refused = await provision(agents(), "session").catch((error: unknown) => error);
    } finally {
      clock.mockRestore();
    }
    expect(refused).toMatchObject({ code: "workspace_conflict" });
    expect(newPanes(before)).toEqual([pane]);
    expect(looks(pane)).toBe(was);
    // What the message tells the person to do ends that one.
    const target = /tmux kill-session -t "([^"]+)"$/u.exec((refused as Error).message)![1]!;
    tmux("kill-session", "-t", target);
    expect(newPanes(before)).toEqual([]);
  });

  /** Makes one whose last mark nobody heard of, with the operation that made it. */
  const unfinished = async (ask: Ask, kind: string, operation: string = randomUUID()) => {
    const before = listed();
    fails = { code: "TMUX_UNAVAILABLE", when: (line) => / -u -t \S+ @tmux_ide_unfin/u.test(line) };
    await expect(ask(kind, operation)).rejects.toThrow("nobody knows whether the");
    fails = null;
    const [pane, ...more] = newPanes(before);
    expect(more).toEqual([]);
    return { pane: pane!, before, operation };
  };

  it.each(makers)(
    "says that nothing was made when tmux never heard it, %s (%s)",
    async (_, kind, maker) => {
      const before = listed();
      fails = { code: "TMUX_UNAVAILABLE", when: (line) => / -P /u.test(line) };
      await expect(maker()(kind)).rejects.toThrow(/^tmux does not answer, so nothing was started/u);
      expect(newPanes(before)).toEqual([]);
    },
  );

  it.each(makers)(
    "closes only one that the request made itself, %s (%s)",
    async (what, kind, maker) => {
      const mark = what === "agent" ? "@agent_hint" : "@ide_type";
      const refused = { code: "TMUX_ERROR", when: (line: string) => line.includes(` ${mark} `) };
      const before = listed();
      fails = refused;
      await expect(maker()(kind)).rejects.toThrow();
      expect(newPanes(before)).toEqual([]);
      // One that was there stays, also when this request can't finish it either.
      const { pane, operation } = await unfinished(maker(), kind);
      tmux("set-option", "-p", "-u", "-t", pane, mark);
      for (const again of [undefined, operation]) {
        fails = refused;
        await expect(maker()(kind, again)).rejects.toThrow();
        fails = null;
        expect(newPanes(before)).toEqual([pane]);
      }
    },
  );

  it.each(makers)(
    "doesn't take over one whose program has ended, %s (%s)",
    async (_, kind, maker) => {
      tmux("set-option", "-g", "remain-on-exit", "on");
      const { pane, before } = await unfinished(maker(), kind);
      tmux("respawn-pane", "-k", "-t", pane, "true");
      await vi.waitFor(() =>
        expect(tmux("display-message", "-p", "-t", pane, "#{pane_dead}")).toBe("1"),
      );
      const session = tmux("display-message", "-p", "-t", pane, "#{session_id}");
      if (kind === "session") tmux("rename-session", "-t", session, "ended");
      await maker()(kind);
      expect(newPanes(before)).toHaveLength(2);
    },
  );

  it("doesn't take over a window that a person gave a name", async () => {
    const { pane, before, operation } = await unfinished(
      (...args) => create(panes(), ...args),
      "window",
    );
    tmux("rename-window", "-t", pane, "theirs");
    await expect(create(panes(), "window", operation)).rejects.toMatchObject({
      code: "pane_resource_changed",
    });
    await create(panes(), "window");
    expect(newPanes(before)).toHaveLength(2);
    expect(tmux("display-message", "-p", "-t", pane, "#{window_name}")).toBe("theirs");
  });

  it("takes no pane of an earlier request for its own when making one fails", async () => {
    const before = listed();
    const [operation, earlier] = [randomUUID(), randomUUID()];
    const authority = new WorkspacePaneCreationAuthority({
      ...{ daemonInstanceId: GENERATION, registry },
      io: {
        runTmux: async (args) => {
          if (!args.includes("-P")) return run(args);
          // tmux only now does what the earlier request asked.
          const late = args.map((arg) =>
            arg
              .replaceAll(operation, earlier)
              .replaceAll(operation.replaceAll("-", ""), earlier.replaceAll("-", "")),
          );
          tmux(...late);
          throw new TmuxError("no space for a new pane", "TMUX_ERROR");
        },
      },
    });
    await expect(create(authority, "window", operation)).rejects.toThrow();
    const [pane, ...more] = newPanes(before);
    expect(more).toEqual([]);
    expect(option(pane!, "@tmux_ide_creation_id")).toBe(earlier);
    expect(option(pane!, "@tmux_ide_unfinished")).not.toBe("");
  });

  it("keeps an agent when tmux doesn't list it once it was made", async () => {
    const before = listed();
    const authority = agents();
    unseen = () => newPanes(before).length > 0;
    await expect(provision(authority, "window")).rejects.toThrow("nobody knows whether the agent");
    unseen = () => false;
    const made = newPanes(before);
    expect(made).toHaveLength(1);
    await expect(provision(authority, "window")).resolves.toMatchObject({ outcome: "created" });
    expect(newPanes(before)).toEqual(made);
  });

  it("doesn't take over an agent's pane where another agent runs now", async () => {
    const { pane, before, operation } = await unfinished(
      (...args) => provision(agents(), ...args),
      "window",
    );
    tmux("set-option", "-p", "-t", pane, "@agent_hint", "codex");
    await expect(provision(agents(), "window", operation)).rejects.toMatchObject({
      code: "agent_changed",
    });
    await provision(agents(), "window");
    expect(newPanes(before)).toHaveLength(2);
    expect(option(pane, "@agent_hint")).toBe("codex");
  });

  it("doesn't take a pane that a person added to an agent's new session for the agent", async () => {
    // Right after tmux made the session: only the session says whose it is.
    fails = { code: "TMUX_UNAVAILABLE", when: (line) => line.startsWith("set-option -p") };
    const before = listed();
    await expect(provision(agents(), "session")).rejects.toThrow("nobody knows whether the");
    fails = null;
    const [pane] = newPanes(before);
    tmux("split-window", "-d", "-b", "-t", pane!, "exec cat");
    const theirs = newPanes(before).find((item) => item !== pane)!;
    // And tmux's global value shows in the list for every other session.
    const session = tmux("display-message", "-p", "-t", pane!, "#{session_id}");
    const [, own] = tmux("show-environment", "-t", session, "TMUX_IDE_AGENT_REQUEST").split("=");
    tmux("set-environment", "-g", "TMUX_IDE_AGENT_REQUEST", own!);
    const start = "env -u NO_COLOR COLORTERM=truecolor COLORFGBG='15;0' cat";
    tmux("new-session", "-d", "-s", "aaa", start);
    await provision(agents(), "session");
    expect(newPanes(before)).toHaveLength(3);
    expect(option(pane!, "@agent_hint")).toBe("claude");
    expect(option(theirs, "@agent_hint")).toBe("");
    expect(option(tmux("list-panes", "-t", "=aaa:", "-F", "#{pane_id}"), "@agent_hint")).toBe("");
  });

  it("marks the new half of a split, whatever window was used last", async () => {
    const before = listed("#{pane_id} #{@tmux_ide_creation_id}");
    await create(panes(), "split");
    const [made, ...more] = listed("#{pane_id} #{@tmux_ide_creation_id}").filter(
      (line) => !before.includes(line),
    );
    // No pane that was there got a mark.
    expect(more).toEqual([]);
    expect(made).toMatch(/^%4 [\w-]{36}$/u);
    expect(listed("#{window_id} #{pane_index} #{pane_id}")).toContain(
      `${tmux("display-message", "-p", "-t", "%1", "#{window_id}")} 2 %4`,
    );
  });

  it.each(["comes", "gets lost"])(
    "splits the pane where it is when its window changed in between, and the answer %s",
    async (answer) => {
      let moved = false;
      let lost = answer === "comes";
      const authority = new WorkspacePaneCreationAuthority({
        ...{ daemonInstanceId: GENERATION, registry },
        io: {
          runTmux: async (args) => {
            if (!moved && args[0] === "if-shell") {
              moved = true;
              tmux("split-window", "-d", "-b", "-t", "%1", "exec cat");
            }
            const output = await run(args);
            if (lost || !listed().includes("%5")) return output;
            lost = true;
            throw Object.assign(new TmuxReadStopped(), { stdout: "", stderr: "" });
          },
        },
      });
      const operation = randomUUID();
      if (!lost)
        await expect(create(authority, "split", operation)).rejects.toThrow("nobody knows whether");
      await create(authority, "split", operation);
      const order = tmux(
        "list-panes",
        "-t",
        "%1",
        "-F",
        "#{pane_id} #{?@tmux_ide_creation_id,new,}",
      );
      expect(order.split("\n")).toEqual(["%0 ", "%4 ", "%1 ", "%5 new"]);
    },
  );

  it("leaves the marks of another pane alone when a hook moves the new one", async () => {
    tmux("set-option", "-p", "-t", "%0", "@tmux_ide_pane_id", "pane.first");
    tmux("set-hook", "-g", "after-split-window", "swap-pane -d -s %0 -t %4");
    await create(panes(), "split");
    expect(listed().slice(0, 1)).not.toEqual(["%0"]);
    expect(option("%0", "@tmux_ide_pane_id")).toBe("pane.first");
    expect(option("%0", "@tmux_ide_creation_id")).toBe("");
    expect(option("%4", "@ide_type")).toBe("shell");
  });

  it("says that there is no room for a split, and makes nothing", async () => {
    tmux("resize-window", "-t", "%1", "-x", "2", "-y", "3");
    const before = listed();
    const [authority, operation] = [panes(), randomUUID()];
    await expect(create(authority, "split", operation)).rejects.toMatchObject({
      code: "pane_creation_failed",
      message: "There is no room for another pane there. Nothing was made.",
    });
    expect(newPanes(before)).toEqual([]);
  });

  it.each(["pane", "agent"])("keeps a %s when a hook gives its window a name", async (what) => {
    tmux("set-hook", "-g", "after-new-window", "rename-window hooked");
    const before = listed();
    await (what === "pane" ? create(panes(), "window") : provision(agents(), "window"));
    expect(newPanes(before)).toHaveLength(1);
  });

  describe("an agent that is changed", () => {
    const act = async (
      authority: FleetLifecycleAuthority,
      mutation: "stop" | "restart" | "kill",
      operation: string = randomUUID(),
    ) => {
      const facts = (await fleet())!;
      const session = facts.find(({ name }) => name === "work")!;
      const pane = session.panes.find((item) => item.agentHintRaw === "claude")!;
      return authority.mutateAgent(operation, GENERATION, {
        expectedCatalogRevision: fleetCatalogRevisionForFacts(facts),
        ...{ fleetSessionId: fleetSessionIdForName("work"), mutation },
        agentId: fleetAgentIdForPane("work", pane),
      });
    };
    const interrupts = () => sent.filter((args) => args.join(" ").includes("'send-keys'")).length;

    it.each(["stop", "restart", "kill"] as const)(
      "doesn't %s it again for the same request",
      async (mutation) => {
        const authority = agents();
        await provision(authority, "window");
        const [pane] = listed("#{pane_id} #{@agent_hint}").filter((line) =>
          line.endsWith("claude"),
        );
        const program = () => tmux("display-message", "-p", "-t", "%4", "#{pane_pid}");
        expect(pane).toBe("%4 claude");
        const before = program();
        // Asked nothing yet, or the first change had no answer.
        const questions = mutation === "restart" ? 4 : 0;
        if (questions) {
          [silentAt, asked, sent, does] = [1, 0, [], true];
          await expect(act(authority, mutation)).rejects.toThrow(
            /^tmux does not answer, so the agent was not restarted/u,
          );
        }
        const operation = randomUUID();
        [silentAt, asked, sent, does] = [questions + 1, 0, [], false];
        await expect(act(authority, mutation, operation)).rejects.toThrow(
          `nobody knows whether the agent was ${{ stop: "stopped", restart: "restarted", kill: "closed" }[mutation]}`,
        );
        expect(asked).toBe(questions + 1);
        silentAt = 0;
        await expect(act(authority, mutation, operation)).rejects.toThrow("nobody knows whether");
        expect(asked).toBe(questions + 1);
        expect(program()).toBe(before);
        // Somebody looked, and asks for it again.
        await expect(act(authority, mutation)).resolves.toMatchObject({ outcome: "applied" });
        if (mutation === "kill") expect(listed()).not.toContain("%4");
        if (mutation === "restart") expect(program()).not.toBe(before);
        if (mutation === "stop") expect(interrupts()).toBe(3);
      },
    );

    it.each(["stop", "restart", "kill"] as const)(
      "says that it didn't %s when tmux never heard it, and does it for the same request later",
      async (mutation) => {
        const authority = agents();
        await provision(authority, "window");
        const operation = randomUUID();
        fails = { code: "TMUX_UNAVAILABLE", when: (line) => line.startsWith("if-shell") };
        const done = { stop: "stopped", restart: "restarted", kill: "closed" }[mutation];
        await expect(act(authority, mutation, operation)).rejects.toThrow(
          `tmux does not answer, so the agent was not ${done}`,
        );
        fails = null;
        await expect(act(authority, mutation, operation)).resolves.toMatchObject({
          outcome: "applied",
        });
      },
    );

    it.each(["stop", "restart", "kill"] as const)(
      "doesn't %s what a person started in its pane meanwhile",
      async (mutation) => {
        await provision(agents(), "window");
        const facts = await fleet();
        tmux("respawn-pane", "-k", "-t", "%4", "exec cat");
        const program = tmux("display-message", "-p", "-t", "%4", "#{pane_pid}");
        const authority = new FleetLifecycleAuthority({
          ...{
            daemonInstanceId: GENERATION,
            productVersion: "test",
            startedAt: "2027-01-01T00:00:00Z",
          },
          ...{ registry, runTmux: run, readFleet: async () => facts, ensureChromeUpdater: false },
        });
        const session = facts!.find(({ name }) => name === "work")!;
        const pane = session.panes.find((item) => item.agentHintRaw === "claude")!;
        await expect(
          authority.mutateAgent(randomUUID(), GENERATION, {
            expectedCatalogRevision: fleetCatalogRevisionForFacts(facts!),
            ...{ fleetSessionId: fleetSessionIdForName("work"), mutation },
            agentId: fleetAgentIdForPane("work", pane),
          }),
        ).rejects.toMatchObject({ code: "agent_not_found" });
        expect(tmux("display-message", "-p", "-t", "%4", "#{pane_pid}")).toBe(program);
      },
    );
  });
});
