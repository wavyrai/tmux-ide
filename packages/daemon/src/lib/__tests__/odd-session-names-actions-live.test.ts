/** What a person does in a session whose name tmux reads as something else (#1191). */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WorkspaceMultiplexerAuthority } from "../workspace-multiplexer-verbs.ts";
import { WorkspacePaneCreationAuthority } from "../workspace-pane-creation.ts";
import { WorkspaceRegistry } from "../workspace-registry.ts";

const NAMES = ["a$b", "$x", "$", 'a"b', "a\\b", "=y", "@x", "%x", "~x", "a.b", "a:b", "a;", "é$"];

describe("a session with an odd name", () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
  const daemon = randomUUID();
  let root = "";
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-u", "-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trimEnd();
  const others = () =>
    tmux("list-panes", "-a", "-F", "#{session_name} #{pane_id} #{pane_width} #{window_name}")
      .split("\n")
      .filter((line) => /^(?:a|b|x|y|zz-newest) /u.test(line));

  beforeAll(() => {
    root = realpathSync(mkdtempSync("/tmp/tmux-odd-actions-"));
    // What the names mean when tmux reads them another way.
    for (const name of ["a", "b", "x", "y", "zz-newest"])
      tmux("new-session", "-d", "-s", name, "cat");
  });
  afterAll(() => {
    try {
      tmux("kill-server");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(NAMES)("%j: rename to it, use it, rename it back", async (name) => {
    const made = tmux(
      ...["new-session", "-d", "-x", "100", "-y", "30", "-s", "plain"],
      ...["-P", "-F", "#{session_id} #{window_id} #{pane_id}", "cat"],
    );
    const [id = "", windowId = "", pane = ""] = made.split(" ");
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.first");
    const before = others();
    const registry = new WorkspaceRegistry({
      ...{ dir: join(root, `registry-${id.slice(1)}`), listSessions: () => [] },
    });
    registry.add({ name: "live", sessionName: "plain", projectDir: root });
    const tmuxAuthority = {
      executablePath: execFileSync("which", ["tmux"], { encoding: "utf8" }).trim(),
      socketSelector: { kind: "path" as const, path: join(root, "s") },
    };
    const authority = new WorkspaceMultiplexerAuthority({
      ...{ daemonInstanceId: daemon, registry, tmuxAuthority },
    });
    const adopt = (sessionName: string) =>
      authority.adoptPaneInventory([
        { sessionName, runtimePaneId: pane, windowId, semanticPaneId: "pane.first" },
      ]);
    adopt("plain");
    const request = (intent: Record<string, unknown>) => ({
      ...{ operationId: randomUUID(), expectedDaemonInstanceId: daemon },
      intent: { workspaceName: "live", ...intent } as never,
    });
    const nameNow = () => tmux("display-message", "-p", "-t", pane, "#{session_name}");
    const rename = (to: string) =>
      authority.mutate(request({ verb: "workspace.rename", scope: "session", name: to }));
    const panes = () => tmux("list-panes", "-s", "-t", id, "-F", "#{pane_id}").split("\n");
    try {
      const renamed = (await rename(name)) as { name: string };
      expect(nameNow()).toBe(renamed.name);
      // tmux itself writes a backslash in a name twice.
      expect(renamed.name).toBe(name.replaceAll("\\", "\\\\"));

      const first = { semanticPaneId: "pane.first" };
      await authority.sendToPane(
        request({ verb: "workspace.pane.send", ...first, origin: "cli", text: "hi", submit: true }),
      );
      await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", pane)).toContain("hi"));
      const split = (await authority.mutate(
        request({
          ...{ verb: "workspace.window.split", ...first, direction: "right" },
          displayTitle: "Logs",
        }),
      )) as unknown as { semanticPaneId: string };
      expect(panes()).toHaveLength(2);
      await authority.mutate(
        request({ verb: "workspace.pane.resize", ...first, axis: "cols", cells: 30 }),
      );
      expect(tmux("display-message", "-p", "-t", pane, "#{pane_width}")).toBe("30");
      await authority.mutate(
        request({ verb: "workspace.pane.kill", semanticPaneId: split.semanticPaneId }),
      );
      expect(panes()).toEqual([pane]);

      const creation = new WorkspacePaneCreationAuthority({
        ...{ daemonInstanceId: daemon, registry, tmuxAuthority },
      });
      await creation.create({
        ...{ operationId: randomUUID(), expectedDaemonInstanceId: daemon },
        intent: { kind: "terminal", workspaceName: "live", displayTitle: "Shell" },
      });
      expect(panes()).toHaveLength(2);

      await rename("plain");
      expect(nameNow()).toBe("plain");
      expect(registry.get("live")?.sessionName).toBe("plain");
      await rename(name);
      await authority.mutate(request({ verb: "workspace.session.kill" }));
      expect(tmux("list-sessions", "-F", "#{session_id}").split("\n")).not.toContain(id);
      expect(others()).toEqual(before);
    } finally {
      if (tmux("list-sessions", "-F", "#{session_id}").split("\n").includes(id))
        tmux("kill-session", "-t", id);
    }
  });
});
