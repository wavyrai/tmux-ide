/**
 * A session whose name means something else to tmux after `-t` or between
 * double quotes: `$x` is an id, `a$b` a variable, `=y` the session `y` (#1191).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MirrorControlChannel } from "./control-channel.ts";
import type { MirrorPaneEvent } from "./events.ts";
import { MirrorService } from "./mirror-service.ts";

const NAMES = [
  ...["a$b", "$x", "$", "x$", 'a"b', "a\\b", "x\\"],
  ...["=y", "@x", "%x", "~x", "~", "=", "{x}", "+", "-d"],
  ...["a.b", "a:b", ":", "it's", "a b", "a;", "*", "é$"],
];

describe("a session with an odd name", () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
  let root = "";
  let service: MirrorService;
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-u", "-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trimEnd();

  beforeAll(() => {
    root = realpathSync(mkdtempSync("/tmp/tmux-odd-names-"));
    // What the names mean when tmux reads them another way.
    for (const name of ["a", "b", "x", "y", "d", "zz-newest"])
      tmux("new-session", "-d", "-s", name, "cat");
    service = new MirrorService({
      createIo: (session, handlers) =>
        new MirrorControlChannel({
          ...{ session, handlers, socketPath: join(root, "s"), configFile: "/dev/null" },
        }),
    });
  });
  afterAll(async () => {
    await service?.dispose();
    try {
      tmux("kill-server");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(NAMES)("%j opens, shows what is typed, and follows its own windows", async (name) => {
    const escaped = name.endsWith(";") ? `${name.slice(0, -1)}\\;` : name;
    const made = tmux(
      ...["new-session", "-d", "-P", "-F", "#{session_id} #{pane_id}", "-s", escaped, "cat"],
    );
    const [id = "", pane = ""] = made.split(" ");
    // Some versions of tmux change `.` and `:` in a name.
    const kept = tmux("display-message", "-p", "-t", pane, "#{session_name}");
    try {
      const described = await service.describeSession(kept);
      expect(described.panes).toHaveLength(1);
      const stamp = tmux("show-options", "-pv", "-t", pane, "@tmux_ide_pane_id");
      expect(described.panes[0]!.semanticPaneId).toBe(stamp);

      const events: MirrorPaneEvent[] = [];
      const subscription = await service.subscribe({
        session: kept,
        semanticPaneId: stamp,
        onEvent: (event) => events.push(event),
      });
      subscription.sendText("typed-here");
      const shown = () =>
        events
          .flatMap((event) =>
            event.type === "seed" || event.type === "delta"
              ? [new TextDecoder().decode(event.data)]
              : [],
          )
          .join("");
      await vi.waitFor(() => expect(shown()).toContain("typed-here"), 10_000);
      tmux("split-window", "-d", "-t", pane, "cat");
      await vi.waitFor(
        async () => expect((await service.describeSession(kept)).panes).toHaveLength(2),
        10_000,
      );
      await subscription.close();
    } finally {
      tmux("kill-session", "-t", id);
    }
  });
});
