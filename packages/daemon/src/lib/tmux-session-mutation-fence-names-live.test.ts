/** The reads and changes of a selected session whose name only an id can say (#1191). */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import {
  PANE_SOURCE_CREDENTIAL_OPTION,
  PaneSourceCredentialAuthority,
} from "./pane-source-credentials.ts";
import { createServerGenerationFencedTmuxRunner } from "./tmux-server-generation-runner.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";
import { WorkspacePaneCreationAuthority } from "./workspace-pane-creation.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

it.each(["a:b", "$x", "$", "=y", "plain"])(
  "gives a pane its credential and makes a pane in the selected session %j",
  { timeout: 30_000 },
  async (name) => {
    const root = realpathSync(mkdtempSync("/tmp/tmux-fence-names-"));
    const socket = join(root, "s");
    const tmux = (...args: readonly string[]) =>
      execFileSync("tmux", ["-u", "-S", socket, "-f", "/dev/null", ...args], {
        encoding: "utf8",
      }).trimEnd();
    try {
      for (const other of ["a", "b", "x", "y"]) tmux("new-session", "-d", "-s", other, "cat");
      const format = "#{session_id} #{pid} #{session_created} #{pane_id}";
      const made = tmux("new-session", "-d", "-P", "-F", format, "-s", name, "cat");
      const [id = "", pid = "", created = "", pane = ""] = made.split(" ");
      tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.first");
      const fence = createTmuxSessionMutationFence();
      const run = fence.wrap(
        createServerGenerationFencedTmuxRunner({
          executablePath: execFileSync("which", ["tmux"], { encoding: "utf8" }).trim(),
          socketSelector: { kind: "path", path: socket },
        }),
      );
      const selected = <T>(mutate: () => Promise<T>) =>
        fence.execute({
          liveSessionId: liveSessionIdForNativeIdentity(pid, id, created),
          sessionName: name,
          run: async (args) => tmux(...args),
          mutate,
        });

      const credentials = new PaneSourceCredentialAuthority({ run });
      await selected(async () => credentials.reconcileSession(name));
      const token = tmux("show-options", "-pqv", "-t", pane, PANE_SOURCE_CREDENTIAL_OPTION);
      expect(token).not.toBe("");
      const binding = await selected(async () =>
        credentials.resolveBinding(token, name, "pane.first"),
      );
      expect(binding?.semanticPaneId).toBe("pane.first");

      const registry = new WorkspaceRegistry({
        ...{ dir: join(root, "registry"), listSessions: () => [] },
      });
      registry.add({ name: "live", sessionName: name, projectDir: root });
      const daemon = randomUUID();
      const creation = new WorkspacePaneCreationAuthority({
        ...{ daemonInstanceId: daemon, registry },
        io: { runTmux: async (args) => run(args), canonicalProjectDir: () => root },
      });
      await selected(() =>
        creation.create({
          ...{ operationId: randomUUID(), expectedDaemonInstanceId: daemon },
          intent: { kind: "terminal", workspaceName: "live", displayTitle: "Shell" },
        }),
      );
      const windows = tmux("list-panes", "-a", "-F", "#{session_id}").split("\n");
      expect(windows.filter((session) => session === id)).toHaveLength(2);
      expect(windows).toHaveLength(6);
    } finally {
      tmux("kill-server");
      rmSync(root, { recursive: true, force: true });
    }
  },
);
