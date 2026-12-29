import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { paneNoInputMessage } from "../widgets/lib/pane-comms.ts";
import { recordedInput, recordInput } from "./__tests__/send-texts.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

const stock = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const generation = "11111111-1111-4111-8111-111111111111";

it.skipIf(!stock)(
  "refuses a send to a pane that takes no input, and leaves it as it was",
  async () => {
    const dir = realpathSync(mkdtempSync("/tmp/no-input-"));
    const executablePath = realpathSync(stock);
    const socket = join(dir, "s");
    const tmux = (...args: string[]) =>
      execFileSync(executablePath, ["-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, HOME: dir, TMUX: "" },
      }).trim();
    const file = join(dir, "input");
    try {
      tmux("new-session", "-d", "-s", "work", `seq 1 500; ${recordInput(file)}`);
      const pane = tmux("display-message", "-p", "#{pane_id}");
      tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.a");
      await vi.waitFor(() => expect(existsSync(file)).toBe(true), 5_000);
      const registry = new WorkspaceRegistry({
        dir: join(dir, "registry"),
        listSessions: () => ["work"],
      });
      registry.add({ name: "work", sessionName: "work", projectDir: dir });
      const multiplexer = new WorkspaceMultiplexerAuthority({
        daemonInstanceId: generation,
        registry,
        tmuxAuthority: { executablePath, socketSelector: { kind: "path", path: socket } },
      });
      const send = (text: string, submit: boolean) =>
        multiplexer.sendToPane({
          operationId: randomUUID(),
          expectedDaemonInstanceId: generation,
          intent: {
            ...{ verb: "workspace.pane.send", workspaceName: "work", origin: "sdk" },
            ...{ semanticPaneId: "pane.a", text, submit },
          },
        });
      const state = () =>
        tmux(
          "display-message",
          "-p",
          "-t",
          pane,
          "#{pane_mode} #{scroll_position} #{pane_input_off}",
        );
      const cases = [
        ["pane_in_mode", ["copy-mode", "-u", "-t", pane], ["copy-mode", "-q", "-t", pane]],
        ["pane_in_mode", ["choose-tree", "-t", pane], ["copy-mode", "-q", "-t", pane]],
        ["pane_input_off", ["select-pane", "-d", "-t", pane], ["select-pane", "-e", "-t", pane]],
      ] as const;
      for (const [reason, enter, leave] of cases) {
        tmux(...enter);
        const before = state();
        for (const submit of [true, false])
          await expect(send("q", submit), enter[0]).rejects.toMatchObject({
            code: "mutation_failed",
            message: expect.stringContaining("Nothing was sent"),
            context: expect.objectContaining({ reason }),
          });
        expect(state(), enter[0]).toBe(before);
        expect(readFileSync(file, "utf8")).not.toContain("q");
        tmux(...leave);
        const from = readFileSync(file).length;
        await send("after", true);
        expect(await recordedInput(file, from, "after\r"), enter[0]).toBe("after\r");
      }
      // A user's own hook that fails or prints says nothing about the pane.
      vi.stubEnv("TMUX", `${socket},1,0`);
      for (const hook of ["select-pane -t no-such-pane", "display-message -p noise"]) {
        tmux("set-hook", "-g", "after-display-message", hook);
        expect(paneNoInputMessage(pane), hook).toBeNull();
        for (const submit of [true, false]) {
          const from = readFileSync(file).length;
          await send("hooked", submit);
          const wanted = submit ? "hooked\r" : "hooked";
          expect(await recordedInput(file, from, wanted), hook).toBe(wanted);
        }
        tmux("copy-mode", "-u", "-t", pane);
        expect(paneNoInputMessage(pane), hook).toContain("copy mode");
        await expect(send("q", true), hook).rejects.toMatchObject({
          context: expect.objectContaining({ reason: "pane_in_mode" }),
        });
        tmux("copy-mode", "-q", "-t", pane);
      }
    } finally {
      vi.unstubAllEnvs();
      tmux("kill-server");
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
