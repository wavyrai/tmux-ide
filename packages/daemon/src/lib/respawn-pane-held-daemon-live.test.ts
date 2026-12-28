// #1136: a relaunch pauses the pane for the control clients of sessions that
// don't show it. Here those are the daemon's own: when the pane comes back to
// such a session, its viewer must get the pane, and what it prints after that.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MirrorControlChannel } from "../terminal/mirror/control-channel.ts";
import type { MirrorPaneEvent } from "../terminal/mirror/events.ts";
import { MirrorService } from "../terminal/mirror/mirror-service.ts";
import { respawnPaneHeld } from "./respawn-pane-held.ts";

const executable = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
const POLL = { timeout: 10_000 };

describe.skipIf(!executable)("a relaunch while the daemon shows several sessions", () => {
  let root: string;
  let pane: string;
  let pid: string;
  let mirror: MirrorService;
  /** Per session, what tmux told the daemon's client about pauses. */
  let told: Map<string, string[]>;
  const env = { ...process.env, TMUX: "" };
  const server = () => ["-S", join(root, "sock"), "-f", "/dev/null"];
  const tmux = (args: readonly string[]) =>
    execFileSync(executable, [...server(), ...args], {
      ...{ encoding: "utf8", env, stdio: "pipe" },
      timeout: 5_000,
    }).trim();
  const alive = () => expect(tmux(["display-message", "-p", "#{pid}"])).toBe(pid);

  /** The text the daemon hands a viewer of the pane in this session. */
  const view = async (session: string) => {
    let text = "";
    let live = "";
    const decoder = new TextDecoder();
    const onEvent = (event: MirrorPaneEvent) => {
      if (event.type === "seed") text = decoder.decode(event.data);
      else if (event.type === "delta") {
        const data = decoder.decode(event.data);
        text += data;
        live += data;
      }
    };
    const id = tmux(["show-options", "-pqv", "-t", pane, "@tmux_ide_pane_id"]);
    await expect
      .poll(
        async () => (await mirror.describeSession(session)).panes.map((p) => p.semanticPaneId),
        POLL,
      )
      .toContain(id);
    const viewer = await mirror.subscribe({ session, semanticPaneId: id, onEvent });
    return { text: () => text, live: () => live, close: () => viewer.close() };
  };

  beforeEach(async () => {
    root = mkdtempSync("/tmp/tmi-hdl-");
    told = new Map();
    [pane = "", pid = ""] = tmux([
      ...["new-session", "-d", "-P", "-F", "#{pane_id} #{pid}", "-s", "a"],
      "while :; do echo old line; sleep .05; done",
    ]).split(" ");
    tmux(["new-window", "-d", "-t", "a:", "exec sleep 600"]);
    tmux(["new-session", "-d", "-s", "other", "exec sleep 600"]);
    mirror = new MirrorService({
      executable,
      socketPath: join(root, "sock"),
      configFile: "/dev/null",
      createIo: (session, handlers) =>
        new MirrorControlChannel({
          executable,
          socketPath: join(root, "sock"),
          configFile: "/dev/null",
          session,
          handlers: {
            ...handlers,
            onNotify: (name, rest) => {
              if (name === "pause" || name === "continue")
                told.set(session, [...(told.get(session) ?? []), `${name} ${rest.trim()}`]);
              handlers.onNotify(name, rest);
            },
          },
        }),
    });
    for (const session of ["a", "other"]) await mirror.subscribeLayout(session, () => {});
  });
  afterEach(async () => {
    await mirror.dispose();
    spawnSync(executable, [...server(), "kill-server"], { env, timeout: 5_000 });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it.each([
    ["window", ["move-window", "-s", "a:0", "-t", "other:7"], ["move-window", "-s", "other:7"]],
    ["pane", ["join-pane", "-d", "-t", "other:0"], ["break-pane", "-d"]],
  ] as const)(
    "gives the pane's output again after its %s moved away and back",
    async (_, away, back) => {
      const first = await view("a");
      await expect.poll(first.text, POLL).toContain("old line");
      tmux(away[0] === "join-pane" ? [...away, "-s", pane] : away);
      for (let turn = 0; turn < 3; turn += 1) {
        await respawnPaneHeld(tmux, pane, [
          "respawn-pane",
          "-k",
          "-t",
          pane,
          "echo new one; exec cat",
        ]);
        alive();
      }
      // The client of `a` can't see the pane, and has it paused.
      await expect.poll(() => told.get("a")?.at(-1), POLL).toBe(`pause ${pane}`);
      const there = await view("other");
      await expect.poll(there.text, POLL).toContain("new one");
      tmux(["send-keys", "-t", pane, "typed there", "Enter"]);
      await expect.poll(there.text, POLL).toContain("typed there");

      tmux(away[0] === "join-pane" ? [...back, "-s", pane, "-t", "a:5"] : [...back, "-t", "a:5"]);
      const again = await view("a");
      await expect.poll(again.text, POLL).toContain("typed there");
      tmux(["send-keys", "-t", pane, "typed after", "Enter"]);
      // Sent by tmux as it is printed, not read from the screen.
      await expect.poll(again.live, POLL).toContain("typed after");
      await again.close();
      alive();
    },
    60_000,
  );
});
