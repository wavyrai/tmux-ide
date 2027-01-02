import { execFile, spawnSync } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TmuxRun } from "./chat-panes.js";
import {
  bench,
  hasTmux,
  paneProcesses,
  paneRuns,
  useChatBenchHooks,
  waitFor,
  waitForIdleShell,
} from "./__fixtures__/chat-runtime-bench.ts";

useChatBenchHooks();

/**
 * #922 review: a semantic chat target stays inside its workspace's session,
 * and the stamp and takeover failure paths leave the user's panes alone.
 */
describe
  .skipIf(!hasTmux)
  .sequential("chat panes, target scope and failure paths, live tmux", () => {
    vi.setConfig({ testTimeout: 120_000 });
    it("a semantic target names a pane in the workspace's session only (#922 review)", async () => {
      const b = bench();
      const project = join(b.cwd, "project");
      mkdirSync(project);
      const sessionName = b
        .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
        .trim();
      b.run(["set-option", "-p", "-t", b.target.sourcePane, "@tmux_ide_pane_id", "pane.source"]);
      // Near misses in the workspace's own session.
      for (const stamp of ["pane.source2", "PANE.SOURCE"]) {
        const pane = b
          .run([
            "split-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            b.target.sourcePane,
            "sleep",
            "600",
          ])
          .trim();
        b.run(["set-option", "-p", "-t", pane, "@tmux_ide_pane_id", stamp]);
      }
      // An unstamped neighbour in the chat's window.
      const plain = b
        .run([
          "split-window",
          "-d",
          "-P",
          "-F",
          "#{pane_id}",
          "-t",
          b.target.sourcePane,
          "sleep",
          "600",
        ])
        .trim();
      // Another session, outside every workspace: the same stamp, and one of its own.
      const [, otherSource] = b
        .run([
          "new-session",
          "-d",
          "-s",
          "other-session",
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "sleep",
          "600",
        ])
        .trim()
        .split("\t");
      b.run(["set-option", "-p", "-t", otherSource!, "@tmux_ide_pane_id", "pane.source"]);
      const elsewhere = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", otherSource!, "sleep", "600"])
        .trim();
      b.run(["set-option", "-p", "-t", elsewhere, "@tmux_ide_pane_id", "pane.elsewhere"]);
      const runtime = await b.start({
        workspaces: {
          get: (name) =>
            name === "demo"
              ? { sessionName, projectDir: project }
              : name === "ghost"
                ? { sessionName: "other", projectDir: project }
                : null,
        },
      });
      const intent = {
        target: { workspaceName: "demo", semanticPaneId: "pane.source" },
        harness: "custom",
        placement: "right",
      } as const;
      const first = await runtime.create({ operationId: "op-r1", intent });
      expect(first).toMatchObject({ session: b.target.session, window: b.target.window });
      expect(b.run(["display-message", "-p", "-t", plain, "#{@tmux_ide_pane_id}"]).trim()).toBe("");
      for (const [operationId, target] of [
        ["op-r2", { workspaceName: "demo", semanticPaneId: "pane.elsewhere" }],
        ["op-r3", { workspaceName: "other-session", semanticPaneId: "pane.elsewhere" }],
        ["op-r4", { workspaceName: "ghost", semanticPaneId: "pane.elsewhere" }],
        ["op-r5", { workspaceName: "demo", semanticPaneId: "pane.sourc" }],
        ["op-r6", { workspaceName: "demo", semanticPaneId: "pane.SOURCE" }],
      ] as const) {
        await expect(
          runtime.create({ operationId, intent: { ...intent, target } }),
        ).rejects.toMatchObject({
          code: "bad_request",
        });
      }
      expect(runtime.service.list().map((session) => session.chatId)).toEqual([first.chatId]);
    });

    it("a stamp's text cannot name a pane in another session (#922 review)", async () => {
      const b = bench();
      const sessionName = b
        .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
        .trim();
      const [, victim] = b
        .run([
          "new-session",
          "-d",
          "-s",
          "victim",
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "sleep",
          "600",
        ])
        .trim()
        .split("\t");
      b.run([
        "set-option",
        "-p",
        "-t",
        b.target.sourcePane,
        "@tmux_ide_pane_id",
        `junk\n${victim}\tpane.forged`,
      ]);
      const runtime = await b.start({
        workspaces: {
          get: (name) => (name === "demo" ? { sessionName, projectDir: b.cwd } : null),
        },
      });
      await expect(
        runtime.create({
          operationId: "op-f1",
          intent: {
            target: { workspaceName: "demo", semanticPaneId: "pane.forged" },
            harness: "custom",
            placement: "right",
          },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(runtime.service.list()).toEqual([]);
    });

    it("a stamp that cannot be set closes the chat and its pane (#922 review)", async () => {
      const b = bench();
      const runtime = await b.start();
      const run = runtime["server"].current!.run;
      (runtime["server"].current as { run: TmuxRun }).run = (args) => {
        if (args[0] === "set-option" && args.includes("@tmux_ide_pane_id"))
          throw new Error("no stamp");
        return run(args);
      };
      const before = b.run(["list-panes", "-a", "-F", "#{pane_id}"]).trim();
      await expect(
        runtime.create({
          operationId: "op-s1",
          intent: { target: { pane: b.target.sourcePane }, harness: "custom", placement: "right" },
        }),
      ).rejects.toMatchObject({ code: "pane_creation_failed" });
      expect(b.run(["list-panes", "-a", "-F", "#{pane_id}"]).trim()).toBe(before);
      expect(runtime.service.list()).toEqual([]);
    });

    it("here never replaces a process in another session (#922 review)", async () => {
      const b = bench();
      const sessionName = b
        .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
        .trim();
      const [, victim] = b
        .run([
          "new-session",
          "-d",
          "-s",
          "victim-session",
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "sleep",
          "600",
        ])
        .trim()
        .split("\t");
      b.run(["set-option", "-p", "-t", victim!, "@tmux_ide_pane_id", "pane.victim"]);
      b.run([
        "set-option",
        "-p",
        "-t",
        b.target.sourcePane,
        "@tmux_ide_pane_id",
        `junk\n${victim}\tpane.forged`,
      ]);
      const victimPid = b.run(["display-message", "-p", "-t", victim!, "#{pane_pid}"]).trim();
      const runtime = await b.start({
        workspaces: {
          get: (name) =>
            name === "demo"
              ? { sessionName, projectDir: b.cwd }
              : name === "gone"
                ? { sessionName: "victim", projectDir: b.cwd }
                : null,
        },
      });
      for (const [operationId, target] of [
        ["op-h1", { workspaceName: "demo", semanticPaneId: "pane.forged" }],
        ["op-h2", { workspaceName: "gone", semanticPaneId: "pane.victim" }],
      ] as const) {
        await runtime
          .create({ operationId, intent: { target, harness: "custom", placement: "here" } })
          .catch(() => undefined);
      }
      expect(b.run(["display-message", "-p", "-t", victim!, "#{pane_pid}"]).trim()).toBe(victimPid);
      expect(runtime.service.list()).toEqual([]);
    });

    it("here takes only a pane idle at its shell, and says a busy one is busy (#922 PM)", async () => {
      const b = bench();
      const runtime = await b.start();
      const pid = (pane: string): string =>
        b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim();
      const foreground = (pane: string): string =>
        b.run(["display-message", "-p", "-t", pane, "#{pane_current_command}"]).trim();
      // A pane running a program, and a shell with a job in the foreground.
      const program = b
        .run([
          "split-window",
          "-d",
          "-P",
          "-F",
          "#{pane_id}",
          "-t",
          b.target.sourcePane,
          "sleep",
          "600",
        ])
        .trim();
      const job = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      b.run(["send-keys", "-t", job, "sleep 600", "Enter"]);
      await waitFor(() => foreground(job) === "sleep", "the shell's foreground job");
      for (const [operationId, pane] of [
        ["op-b1", program],
        ["op-b2", job],
      ] as const) {
        const before = pid(pane);
        await expect(
          runtime.create({
            operationId,
            intent: { target: { pane }, harness: "custom", placement: "here" },
          }),
        ).rejects.toMatchObject({
          code: "bad_request",
          message: "That pane is busy: sleep is running in it.",
        });
        expect(pid(pane)).toBe(before);
        expect(foreground(pane)).toBe("sleep");
      }
      expect(runtime.service.list()).toEqual([]);
      // An idle shell is taken (macOS runs /bin/sh as bash).
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, idle);
      const created = await runtime.create({
        operationId: "op-b3",
        intent: { target: { pane: idle }, harness: "custom", placement: "here" },
      });
      expect(created.pane).toBe(idle);
    });

    it("here refuses a pane whose shell is running a script (#922 review 3)", async () => {
      const b = bench();
      const runtime = await b.start();
      const pid = (pane: string): string =>
        b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim();
      const script = b
        .run([
          "split-window",
          "-d",
          "-P",
          "-F",
          "#{pane_id}",
          "-t",
          b.target.sourcePane,
          "bash -c 'sleep 600; echo done'",
        ])
        .trim();
      // Wait until the script runs, not for a foreground name: on Linux the
      // bench's /bin/sh is dash, so that name need not be "bash" (#513 CI).
      await waitFor(
        () => paneRuns(b, script, "sleep 600"),
        "the script's sleep",
        60_000,
        () => `pane processes: ${JSON.stringify(paneProcesses(b, script))}`,
      );
      const before = pid(script);
      await runtime
        .create({
          operationId: "op-r3",
          intent: { target: { pane: script }, harness: "custom", placement: "here" },
        })
        .catch(() => undefined);
      expect(pid(script)).toBe(before);
      expect(runtime.service.list()).toEqual([]);
    }, 90_000);

    it("here refuses a shell running a script it was asked to run (#922 review 3)", async () => {
      const b = bench();
      const runtime = await b.start();
      const shell = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      b.run(["send-keys", "-t", shell, "bash -c 'sleep 600; echo done'", "Enter"]);
      await waitFor(
        () =>
          paneRuns(b, shell, "sleep 600") &&
          b.run(["display-message", "-p", "-t", shell, "#{pane_current_command}"]).trim() ===
            "bash",
        "the script in the foreground",
        60_000,
        () => `pane processes: ${JSON.stringify(paneProcesses(b, shell))}`,
      );
      const pid = b.run(["display-message", "-p", "-t", shell, "#{pane_pid}"]).trim();
      await runtime
        .create({
          operationId: "op-r4",
          intent: { target: { pane: shell }, harness: "custom", placement: "here" },
        })
        .catch(() => undefined);
      expect(b.run(["display-message", "-p", "-t", shell, "#{pane_pid}"]).trim()).toBe(pid);
      expect(runtime.service.list()).toEqual([]);
    }, 90_000);

    it("here refuses a shell that exec'd a script, or whose start command only ends in a shell's name (#922 review 4)", async () => {
      const b = bench();
      const runtime = await b.start();
      const fmt = (pane: string, format: string): string =>
        b.run(["display-message", "-p", "-t", pane, format]).trim();
      const open = (...command: string[]): string =>
        b
          .run([
            "split-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            b.target.sourcePane,
            ...command,
          ])
          .trim();
      const here = (operationId: string, pane: string) =>
        runtime.create({
          operationId,
          intent: { target: { pane }, harness: "custom", placement: "here" },
        });
      // `exec` keeps the shell's pid and foreground group, so only the pane's
      // own command line shows the script.
      const execd = open();
      await waitForIdleShell(b, execd);
      b.run(["send-keys", "-t", execd, "exec bash -c 'sleep 600; echo done'", "Enter"]);
      await waitFor(() => paneRuns(b, execd, "sleep 600"), "the exec'd script's sleep", 60_000);
      const execdPid = fmt(execd, "#{pane_pid}");
      await expect(here("op-x1", execd)).rejects.toMatchObject({ code: "bad_request" });
      expect(fmt(execd, "#{pane_pid}")).toBe(execdPid);
      // A start command is a whole line, not a path: these end in "/bin/bash"
      // or run a script through a shell's -c.
      for (const [operationId, command] of [
        ["op-x2", "sleep 600; ls /bin/bash"],
        ["op-x4", "bash -lc 'sleep 600; echo done'"],
      ] as const) {
        const line = open(command);
        await waitFor(() => paneRuns(b, line, "sleep 600"), "the line's sleep", 60_000);
        const linePid = fmt(line, "#{pane_pid}");
        await expect(here(operationId, line)).rejects.toMatchObject({ code: "bad_request" });
        expect(fmt(line, "#{pane_pid}")).toBe(linePid);
      }
      expect(runtime.service.list()).toEqual([]);
    }, 120_000);

    it.each(["bash -l", "bash --norc", "/bin/bash -l"])(
      "here takes a fresh pane whose default-command is %s (#922 review 4)",
      async (command) => {
        const b = bench();
        b.run(["set-option", "-g", "default-command", command]);
        const runtime = await b.start();
        const fresh = b
          .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
          .trim();
        await waitFor(
          () => paneProcesses(b, fresh).some((line) => line.trim() === command),
          "the shell",
          60_000,
        );
        await waitForIdleShell(b, fresh);
        const created = await runtime.create({
          operationId: "op-x3",
          intent: { target: { pane: fresh }, harness: "custom", placement: "here" },
        });
        expect(created.pane).toBe(fresh);
      },
    );

    it("here counts a pane as busy when its command line can't be read (#922 review 4)", async () => {
      const b = bench();
      const runtime = await b.start({ commandLine: () => null });
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, idle);
      await expect(
        runtime.create({
          operationId: "op-x5",
          intent: { target: { pane: idle }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
    });

    // PM decision 3 Dec (#922 review 4, item 3): a stopped job of the shell
    // makes it busy, named; a running background job, `wait`, `read` and a
    // builtin loop are known limits.
    const hasCommand = (name: string): boolean =>
      spawnSync("sh", ["-c", `command -v ${name}`], { stdio: "ignore" }).status === 0;
    /** The `ps` state of the pane's descendants running `command`. */
    const states = (b: ReturnType<typeof bench>, pane: string, command: string): string[] => {
      const root = b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim();
      const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,stat=,command="], { encoding: "utf8" })
        .stdout.split("\n")
        .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line))
        .filter((match): match is RegExpExecArray => match !== null);
      const tree = new Set([root]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const [, pid, ppid] of rows)
          if (!tree.has(pid!) && tree.has(ppid!)) {
            tree.add(pid!);
            grew = true;
          }
      }
      return rows
        .filter(([, pid, , , line]) => tree.has(pid!) && line!.trim() === command)
        .map(([, , , stat]) => stat!);
    };

    it.each([
      ["sleep 600", "sleep"],
      ["vim", "vim"],
    ])(
      "here refuses a shell with a stopped job (%s), and names it (#922 PM 3 Dec)",
      async (command, program) => {
        if (!hasCommand(program)) return;
        const b = bench();
        const runtime = await b.start();
        const pane = b
          .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
          .trim();
        await waitForIdleShell(b, pane);
        b.run(["send-keys", "-t", pane, command, "Enter"]);
        await waitFor(() => paneRuns(b, pane, command), `${command} running`, 60_000);
        b.run(["send-keys", "-t", pane, "C-z"]);
        await waitFor(
          () =>
            states(b, pane, command).some((stat) => stat.startsWith("T")) &&
            /^-?(sh|bash|dash|zsh)$/u.test(
              b.run(["display-message", "-p", "-t", pane, "#{pane_current_command}"]).trim(),
            ),
          `${command} stopped, the shell in front`,
          60_000,
          () => `states ${JSON.stringify(states(b, pane, command))}`,
        );
        const pid = b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim();
        await expect(
          runtime.create({
            operationId: `op-z-${program}`,
            intent: { target: { pane }, harness: "custom", placement: "here" },
          }),
        ).rejects.toMatchObject({
          code: "bad_request",
          message: `That pane is busy: ${program} is running in it.`,
        });
        expect(b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]).trim()).toBe(pid);
        expect(states(b, pane, command).some((stat) => stat.startsWith("T"))).toBe(true);
      },
      120_000,
    );

    it("here takes a shell whose children only run in the background (a known limit, #922 PM 3 Dec)", async () => {
      const b = bench();
      const runtime = await b.start();
      const pane = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, pane);
      b.run(["send-keys", "-t", pane, "sleep 600 &", "Enter"]);
      await waitFor(() => paneRuns(b, pane, "sleep 600"), "the background job", 60_000);
      const created = await runtime.create({
        operationId: "op-bg",
        intent: { target: { pane }, harness: "custom", placement: "here" },
      });
      expect(created.pane).toBe(pane);
    }, 120_000);

    it("here takes a zsh whose prompt runs a helper child (#922 PM 3 Dec)", async () => {
      if (!hasCommand("zsh")) return;
      const b = bench();
      const zdotdir = join(b.cwd, "zdotdir");
      mkdirSync(zdotdir);
      // A prompt helper: a child of the shell that runs while it waits.
      writeFileSync(join(zdotdir, ".zshrc"), "sleep 601 &!\nPROMPT='%# '\n");
      b.run(["set-environment", "-g", "ZDOTDIR", zdotdir]);
      b.run(["set-option", "-g", "default-command", "zsh"]);
      const runtime = await b.start();
      const pane = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitFor(() => paneRuns(b, pane, "sleep 601"), "the prompt helper", 60_000);
      const created = await runtime.create({
        operationId: "op-zsh",
        intent: { target: { pane }, harness: "custom", placement: "here" },
      });
      expect(created.pane).toBe(pane);
    }, 120_000);

    it("here waits for a fresh shell's startup files, but not for a real job (#922 N4)", async () => {
      const b = bench();
      const rc = join(b.cwd, "slow-rc.sh");
      // `set -m` first, so the rc's sleep runs in front of the shell, as
      // Ubuntu's startup `locale` did in CI (#513).
      writeFileSync(rc, "set -m\nsleep 1\n");
      // Interactive sh (dash, or bash as sh) reads $ENV at startup.
      b.run(["set-environment", "-g", "ENV", rc]);
      const runtime = await b.start();
      const split = (): string =>
        b.run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane]).trim();
      // Chat picked while the rc file still sleeps: taken, no refusal.
      const fresh = split();
      await waitFor(() => paneRuns(b, fresh, "sleep 1"), "the rc file's sleep", 60_000);
      const created = await runtime.create({
        operationId: "op-n4a",
        intent: { target: { pane: fresh }, harness: "custom", placement: "here" },
      });
      expect(created.pane).toBe(fresh);
      // A job the user starts in a fresh pane is still refused after the wait.
      const busy = split();
      b.run(["send-keys", "-t", busy, "sleep 600", "Enter"]);
      await waitFor(() => paneRuns(b, busy, "sleep 600"), "the job", 60_000);
      const pid = b.run(["display-message", "-p", "-t", busy, "#{pane_pid}"]).trim();
      await expect(
        runtime.create({
          operationId: "op-n4b",
          intent: { target: { pane: busy }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(b.run(["display-message", "-p", "-t", busy, "#{pane_pid}"]).trim()).toBe(pid);
      expect(paneRuns(b, busy, "sleep 600")).toBe(true);
    }, 120_000);

    // Ubuntu's dash forks the command tmux gives it with -c instead of
    // exec'ing it, so a default-command shell runs as the only child of
    // `sh -c <shell>` (#513 CI). This wrapper does the same on any system.
    const forkingShell = (b: ReturnType<typeof bench>): string | null => {
      const source = join(b.cwd, "fsh.c");
      const binary = join(b.cwd, "fsh");
      writeFileSync(
        source,
        [
          "#include <stdlib.h>",
          "#include <string.h>",
          "#include <sys/wait.h>",
          "#include <unistd.h>",
          "int main(int argc, char **argv) {",
          '  if (argc == 3 && strcmp(argv[1], "-c") == 0) {',
          "    pid_t child = fork();",
          // bash execs a single command, so the tree is `fsh -c X`, `X` even
          // where /bin/sh is dash, which would fork once more (#513 CI).
          '    if (child == 0) { execl("/bin/bash", "bash", "-c", argv[2], (char *)0); _exit(127); }',
          "    int status = 0;",
          "    waitpid(child, &status, 0);",
          "    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;",
          "  }",
          '  execv("/bin/sh", argv);',
          "  return 127;",
          "}",
          "",
        ].join("\n"),
      );
      return spawnSync("cc", ["-o", binary, source], { stdio: "ignore" }).status === 0
        ? binary
        : null;
    };

    it.each(["bash -l", "bash --norc"])(
      "here takes a fresh pane whose shell (%s) runs under a forking sh -c (#513 CI, Linux dash)",
      async (command) => {
        const b = bench();
        const wrapper = forkingShell(b);
        if (wrapper === null) return;
        b.run(["set-option", "-g", "default-shell", wrapper]);
        b.run(["set-option", "-g", "default-command", command]);
        const runtime = await b.start();
        const fresh = b
          .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
          .trim();
        await waitFor(
          () => paneProcesses(b, fresh).some((line) => line.trim() === command),
          "the shell under the wrapper",
          60_000,
        );
        // As on Ubuntu: the wrapper stays, with the shell as its one child.
        expect(paneProcesses(b, fresh)).toEqual([`fsh -c ${command}`, command]);
        await waitForIdleShell(b, fresh);
        const created = await runtime.create({
          operationId: "op-fsh",
          intent: { target: { pane: fresh }, harness: "custom", placement: "here" },
        });
        expect(created.pane).toBe(fresh);
      },
      120_000,
    );

    it("here still refuses a forking sh -c that runs more than a bare shell (#513 CI)", async () => {
      const b = bench();
      const wrapper = forkingShell(b);
      if (wrapper === null) return;
      b.run(["set-option", "-g", "default-shell", wrapper]);
      b.run(["set-option", "-g", "default-command", "bash -l; sleep 600"]);
      const runtime = await b.start();
      const pane = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitFor(
        () => paneProcesses(b, pane).some((line) => line.trim() === "bash -l"),
        "the shell",
        60_000,
      );
      await expect(
        runtime.create({
          operationId: "op-fsh-busy",
          intent: { target: { pane }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
    }, 120_000);

    it("here refuses a sh -c wrapper unless its one child is that bare shell (#513 CI)", async () => {
      const b = bench();
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, idle);
      const pid = b.run(["display-message", "-p", "-t", idle, "#{pane_pid}"]).trim();
      const child = String(Number(pid) + 1);
      // The accepted case runs last: its takeover turns the pane into a chat.
      for (const [operationId, line, kids, ok] of [
        ["op-k2", "sh -c bash -l", [], false],
        [
          "op-k3",
          "sh -c bash -l",
          [
            { pid: child, command: "bash -l" },
            { pid: "1", command: "sleep 600" },
          ],
          false,
        ],
        ["op-k4", "sh -c bash -l", [{ pid: child, command: "bash -lc true" }], false],
        ["op-k5", "sh -c bash -l", null, false],
        [
          "op-k6",
          "sh -c bash -l; sleep 600",
          [{ pid: child, command: "bash -l; sleep 600" }],
          false,
        ],
        ["op-k7", "python3 -c bash -l", [{ pid: child, command: "bash -l" }], false],
        ["op-k1", "sh -c bash -l", [{ pid: child, command: "bash -l" }], true],
      ] as const) {
        const runtime = await b.start({
          commandLine: (asked) => (String(asked) === pid ? line : "bash -l"),
          shellChildren: () => (kids === null ? null : [...kids]),
          foregroundGroup: () => child,
          workDone: () => "0:00.01",
        });
        const create = runtime.create({
          operationId,
          intent: { target: { pane: idle }, harness: "custom", placement: "here" },
        });
        if (ok) await expect(create).resolves.toMatchObject({ pane: idle });
        else await expect(create, operationId).rejects.toMatchObject({ code: "bad_request" });
        await runtime.dispose();
      }
    }, 120_000);

    it("here refuses a shell given a long option with a value (#922 review 5)", async () => {
      const b = bench();
      // fish runs `--command=<cmd>`; only an option without a value is bare.
      const runtime = await b.start({ commandLine: () => "fish --command=./job.sh" });
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, idle);
      await expect(
        runtime.create({
          operationId: "op-y3",
          intent: { target: { pane: idle }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
    }, 120_000);

    it("here's startup wait reads tmux asynchronously, so the event loop stays responsive (#922 PM)", async () => {
      const b = bench();
      const rc = join(b.cwd, "slow-rc.sh");
      writeFileSync(rc, "set -m\nsleep 1\n");
      b.run(["set-environment", "-g", "ENV", rc]);
      const asyncReads: string[] = [];
      const runtime = await b.start({
        runAsync: (args) =>
          new Promise((resolve, reject) => {
            asyncReads.push(args[0] ?? "");
            execFile("tmux", ["-S", b.tmuxSocket, ...args], { encoding: "utf8" }, (error, out) =>
              error ? reject(error) : resolve(out),
            );
          }),
      });
      // Count the blocking reads of the pane's facts while `here` decides.
      const run = runtime["server"].current!.run;
      let syncFactsReads = 0;
      (runtime["server"].current as { run: TmuxRun }).run = (args) => {
        if (args[0] === "display-message" && String(args[4]).includes("#{pane_current_command}"))
          syncFactsReads += 1;
        return run(args);
      };
      const fresh = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitFor(() => paneRuns(b, fresh, "sleep 1"), "the rc file's sleep", 60_000);
      const delay = monitorEventLoopDelay({ resolution: 5 });
      delay.enable();
      const started = Date.now();
      const created = await runtime.create({
        operationId: "op-async",
        intent: { target: { pane: fresh }, harness: "custom", placement: "here" },
      });
      delay.disable();
      expect(created.pane).toBe(fresh);
      // It waited for the rc file, re-reading through runAsync...
      expect(Date.now() - started).toBeGreaterThan(200);
      expect(asyncReads.filter((verb) => verb === "display-message").length).toBeGreaterThan(1);
      // ...and read the pane's facts synchronously only once, before the wait.
      expect(syncFactsReads).toBe(1);
      // No single stall of the loop while it waited (sync ps and tmux calls
      // block for tens of ms each).
      expect(delay.max / 1e6).toBeLessThan(250);
    }, 120_000);

    it("here's busy check never stalls the event loop, even when ps is slow, and polls at its pace (#922 review 6)", async () => {
      const b = bench();
      // A `ps` that takes 300 ms: a synchronous call would stall the loop by that much.
      const shim = join(b.cwd, "slow-ps");
      mkdirSync(shim);
      writeFileSync(join(shim, "ps"), '#!/bin/sh\nsleep 0.3\nexec /bin/ps "$@"\n', { mode: 0o755 });
      const rc = join(b.cwd, "slow-rc.sh");
      writeFileSync(rc, "set -m\nsleep 1\n");
      b.run(["set-environment", "-g", "ENV", rc]);
      const factsReads: number[] = [];
      const runtime = await b.start({
        runAsync: (args) =>
          new Promise((resolve, reject) => {
            if (args[0] === "display-message") factsReads.push(Date.now());
            execFile("tmux", ["-S", b.tmuxSocket, ...args], { encoding: "utf8" }, (error, out) =>
              error ? reject(error) : resolve(out),
            );
          }),
      });
      const fresh = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitFor(() => paneRuns(b, fresh, "sleep 1"), "the rc file's sleep", 60_000);
      const path = process.env.PATH;
      process.env.PATH = `${shim}:${path ?? ""}`;
      const delay = monitorEventLoopDelay({ resolution: 5 });
      delay.enable();
      try {
        const created = await runtime.create({
          operationId: "op-slow-ps",
          intent: { target: { pane: fresh }, harness: "custom", placement: "here" },
        });
        expect(created.pane).toBe(fresh);
      } finally {
        delay.disable();
        process.env.PATH = path;
      }
      expect(delay.max / 1e6).toBeLessThan(250);
      // At most one re-read per 100 ms tick, not a tight loop.
      const span = (factsReads.at(-1) ?? 0) - (factsReads[0] ?? 0);
      expect(factsReads.length).toBeLessThanOrEqual(Math.ceil(span / 100) + 2);
    }, 120_000);

    it("here gives up on a busy fresh pane once its shell is about 3 s old (#922 review 6)", async () => {
      const b = bench();
      const runtime = await b.start();
      const busy = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      const split = Date.now();
      b.run(["send-keys", "-t", busy, "sleep 600", "Enter"]);
      await waitFor(() => paneRuns(b, busy, "sleep 600"), "the job", 60_000);
      await expect(
        runtime.create({
          operationId: "op-bound",
          intent: { target: { pane: busy }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      // The window is the shell's first 3 s, not 3 s from the request.
      expect(Date.now() - split).toBeLessThan(6000);
      expect(paneRuns(b, busy, "sleep 600")).toBe(true);
    }, 120_000);

    it("here counts a pane as busy when its stopped jobs can't be read (#922 PM 3 Dec)", async () => {
      const b = bench();
      const runtime = await b.start({ stoppedChild: () => undefined });
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, idle);
      await expect(
        runtime.create({
          operationId: "op-z-unknown",
          intent: { target: { pane: idle }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
    }, 120_000);

    it("here never ends a fast loop in the pane's shell (#1198)", async () => {
      const b = bench();
      const runtime = await b.start();
      const pane = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitForIdleShell(b, pane);
      const shell = b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      b.run(["send-keys", "-t", pane, "while :; do /usr/bin/true; done", "Enter"]);
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      for (let attempt = 0; attempt < 20; attempt += 1)
        await expect(
          runtime.create({
            operationId: `op-loop-${attempt}`,
            intent: { target: { pane }, harness: "custom", placement: "here" },
          }),
        ).rejects.toMatchObject({ code: "bad_request" });
      expect(b.run(["display-message", "-p", "-t", pane, "#{pane_pid}"])).toBe(shell);
    }, 120_000);

    it("the idle check's edges (#922 review 3)", async () => {
      const b = bench();
      const runtime = await b.start();
      const run = runtime["server"].current!.run;
      let blankShellOption = false;
      let blankForeground = false;
      (runtime["server"].current as { run: TmuxRun }).run = (args) => {
        if (blankShellOption && args[0] === "show-options" && args.includes("default-shell"))
          throw new Error("injected");
        const out = run(args);
        if (
          blankForeground &&
          args[0] === "display-message" &&
          String(args[4]).includes("#{pane_current_command}")
        ) {
          const fields = out.replace(/\n$/u, "").split("\t");
          fields[5] = "";
          return `${fields.join("\t")}\n`;
        }
        return out;
      };
      const split = (...command: string[]): string =>
        b
          .run([
            "split-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            b.target.sourcePane,
            ...command,
          ])
          .trim();
      const here = (operationId: string, pane: string) =>
        runtime.create({
          operationId,
          intent: { target: { pane }, harness: "custom", placement: "here" },
        });
      // The default shell unreadable: a program is still busy.
      blankShellOption = true;
      await expect(here("op-e1", split("sleep", "600"))).rejects.toMatchObject({
        code: "bad_request",
      });
      blankShellOption = false;
      // A foreground tmux can't name is busy, not idle.
      blankForeground = true;
      await expect(here("op-e2", split())).rejects.toMatchObject({
        code: "bad_request",
        message: "That pane is busy: a program is running in it.",
      });
      // Neither readable: still busy.
      blankShellOption = true;
      await expect(here("op-e4", split())).rejects.toMatchObject({ code: "bad_request" });
      blankShellOption = false;
      blankForeground = false;
    });

    it("here counts a pane as busy when its foreground group can't be read (#922 review 3)", async () => {
      const b = bench();
      const runtime = await b.start({ foregroundGroup: () => null });
      const idle = b
        .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
        .trim();
      await waitFor(
        () =>
          ["sh", "bash"].includes(
            b.run(["display-message", "-p", "-t", idle, "#{pane_current_command}"]).trim(),
          ),
        "the idle shell",
      );
      await expect(
        runtime.create({
          operationId: "op-t3",
          intent: { target: { pane: idle }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(runtime.service.list()).toEqual([]);
    });

    it("here's failure paths leave the user's pane in place (#922 review)", async () => {
      const b = bench();
      const split = async (): Promise<string> => {
        const pane = b
          .run(["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", b.target.sourcePane])
          .trim();
        await waitForIdleShell(b, pane);
        return pane;
      };
      const alive = (pane: string): boolean =>
        b
          .run(["list-panes", "-s", "-t", b.target.session, "-F", "#{pane_id}"])
          .split("\n")
          .includes(pane);
      const runtime = await b.start();
      const run = runtime["server"].current!.run;
      let fail: ((args: readonly string[]) => "throw" | "empty" | null) | null = null;
      (runtime["server"].current as { run: TmuxRun }).run = (args) => {
        const how = fail?.(args) ?? null;
        if (how === "throw") throw new Error("injected");
        const out = run(args);
        return how === "empty" ? "" : out;
      };
      // window and right never touch the target pane's process.
      const kept = await split();
      const keptPid = b.run(["display-message", "-p", "-t", kept, "#{pane_pid}"]).trim();
      await runtime.create({
        operationId: "op-w1",
        intent: { target: { pane: kept }, harness: "custom", placement: "window" },
      });
      expect(b.run(["display-message", "-p", "-t", kept, "#{pane_pid}"]).trim()).toBe(keptPid);
      // A taken-over pane keeps the pane on exit.
      const taken = await split();
      await runtime.create({
        operationId: "op-w2",
        intent: { target: { pane: taken }, harness: "custom", placement: "here" },
      });
      expect(b.run(["show-options", "-p", "-v", "-t", taken, "remain-on-exit"]).trim()).toBe("on");
      // The id stamp fails on a taken-over pane: the pane stays.
      const unstamped = await split();
      fail = (args) =>
        args[0] === "set-option" && args.includes("@tmux_ide_pane_id") ? "throw" : null;
      await expect(
        runtime.create({
          operationId: "op-w3",
          intent: { target: { pane: unstamped }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "pane_creation_failed" });
      expect(alive(unstamped)).toBe(true);
      // The placeholder's pid can't be read: the pane gets a shell back, without remain-on-exit.
      const lost = await split();
      fail = (args) => (args[0] === "respawn-pane" && args.includes(";") ? "empty" : null);
      await expect(
        runtime.create({
          operationId: "op-w4",
          intent: { target: { pane: lost }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "pane_creation_failed" });
      fail = null;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(alive(lost)).toBe(true);
      expect(b.run(["show-options", "-p", "-v", "-t", lost, "remain-on-exit"]).trim()).toBe("");
      // What it got back is a shell, not the closed chat's placeholder.
      expect(b.run(["display-message", "-p", "-t", lost, "#{pane_start_command}"])).not.toMatch(
        / chat chat_/u,
      );
      // The placeholder's respawn itself fails: the pane's own process keeps
      // running, and the give-back leaves it alone.
      const busy = await split();
      const busyPid = b.run(["display-message", "-p", "-t", busy, "#{pane_pid}"]).trim();
      fail = (args) => (args[0] === "respawn-pane" && args.includes(";") ? "throw" : null);
      await expect(
        runtime.create({
          operationId: "op-w5",
          intent: { target: { pane: busy }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "pane_creation_failed" });
      fail = null;
      expect(b.run(["display-message", "-p", "-t", busy, "#{pane_pid}"]).trim()).toBe(busyPid);
      expect(b.run(["show-options", "-p", "-v", "-t", busy, "remain-on-exit"]).trim()).toBe("");
    });

    it("a takeover whose placeholder died gives a shell back in the chat's folder (#922 review 2, N2)", async () => {
      const b = bench();
      const elsewhere = join(b.cwd, "elsewhere");
      mkdirSync(elsewhere);
      // An idle shell that started in another folder than the session's.
      const pane = b
        .run([
          "split-window",
          "-d",
          "-P",
          "-F",
          "#{pane_id}",
          "-t",
          b.target.sourcePane,
          "-c",
          elsewhere,
        ])
        .trim();
      await waitForIdleShell(b, pane);
      const runtime = await b.start();
      const run = runtime["server"].current!.run;
      // The placeholder exits at once and its pid is never read: the pane is dead.
      (runtime["server"].current as { run: TmuxRun }).run = (args) => {
        if (args[0] === "respawn-pane" && args.includes(";")) {
          run(["respawn-pane", "-k", "-t", pane, "true"]);
          return "";
        }
        return run(args);
      };
      await expect(
        runtime.create({
          operationId: "op-d1",
          intent: { target: { pane }, harness: "custom", placement: "here" },
        }),
      ).rejects.toMatchObject({ code: "pane_creation_failed" });
      (runtime["server"].current as { run: TmuxRun }).run = run;
      const facts = (): string =>
        b.run(["display-message", "-p", "-t", pane, "#{pane_dead} #{pane_current_path}"]).trim();
      await waitFor(() => facts().startsWith("0 "), "the shell given back");
      expect(facts()).toBe(`0 ${b.cwd}`);
    });

    it("refuses a semantic pane id that could change the pane list's format (#922 review 2, N1)", async () => {
      const b = bench();
      const sessionName = b
        .run(["display-message", "-p", "-t", b.target.sourcePane, "#{session_name}"])
        .trim();
      b.run(["set-option", "-p", "-t", b.target.sourcePane, "@tmux_ide_pane_id", "pane.a"]);
      const runtime = await b.start({
        workspaces: {
          get: (name) => (name === "demo" ? { sessionName, projectDir: b.cwd } : null),
        },
      });
      for (const [operationId, semanticPaneId] of [
        ["op-g1", "pane.a,b}"],
        ["op-g2", "x},#{pane_id},}"],
        ["op-g3", "pane.a}"],
      ] as const) {
        await expect(
          runtime.create({
            operationId,
            intent: {
              target: { workspaceName: "demo", semanticPaneId },
              harness: "custom",
              placement: "right",
            },
          }),
        ).rejects.toMatchObject({ code: "bad_request" });
      }
      expect(runtime.service.list()).toEqual([]);
    });
  });
