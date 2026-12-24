import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  PANE_STREAM_PROTOCOL_VERSION,
  tmuxServerPaneStreamPath,
  TMUX_SERVERS_API_PATH,
} from "@tmux-ide/contracts";
import { createTmuxProcessCounter } from "../../test-support/tmux-process-counter.ts";
import { mountTmuxServerRoutes } from "../command-center/tmux-servers.ts";
import { createNativeTmuxServerOwner, type NativeTmuxServerOwner } from "./tmux-server-owner.ts";
import { TmuxServerOwners } from "./tmux-server-owners.ts";
import { createTmuxServerProbe } from "./tmux-server-registration.ts";

const found = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A session of `panes` panes, four to a window, that tmux-ide has never opened. */
async function fixture(panes: number, directory = "a-project-directory-of-usual-length") {
  const root = realpathSync(mkdtempSync("/tmp/tmux-first-open-"));
  const tmux = realpathSync(found);
  const socket = join(root, "s");
  const project = join(root, directory);
  mkdirSync(project, { recursive: true });
  const run = (...args: string[]) =>
    execFileSync(tmux, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trim();
  const counter = createTmuxProcessCounter(root, tmux);
  const manager = new TmuxServerOwners<NativeTmuxServerOwner>({
    probe: createTmuxServerProbe(counter.executable),
    create: async (registration, scope, observation) =>
      createNativeTmuxServerOwner({
        environmentId: "00000000-0000-4000-8000-000000000001",
        ...scope,
        tmuxAuthority: observation.authority,
        nativeServerIdentity: observation.nativeServerIdentity,
        stateDirectory: join(root, registration.serverId),
        webSocketUrl: `ws://127.0.0.1:12345${tmuxServerPaneStreamPath(scope)}`,
      }),
  });
  closers.push(async () => {
    await manager.dispose();
    spawnSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  });
  const size = ["-x", "200", "-y", "50"];
  run("new-session", "-d", "-s", "big", ...size, "-c", project, "exec sleep 600");
  for (let left = panes, window = 0; left > 0; left -= 4, window += 1) {
    if (window > 0) run("new-window", "-d", "-t", "big:", "-c", project, "exec sleep 600");
    for (let pane = 1; pane < Math.min(4, left); pane += 1)
      run(
        ...["split-window", "-d", "-t", `big:${window}`, "-c", project, "exec sleep 600"],
        ...[";", "select-layout", "-t", `big:${window}`, "tiled"],
      );
  }
  const app = new Hono();
  mountTmuxServerRoutes(app, { owners: manager, ownerToken: "owner" });
  const registration = await manager.register({
    label: "a",
    selector: { kind: "path", path: socket },
  });
  if (registration.state !== "online") throw new Error("owner offline");
  const { serverId, generation } = registration;
  const owner = manager.current({ serverId, generation });
  const { liveSessionId } = (await owner.catalog()).find(
    ({ sessionName }) => sessionName === "big",
  )!;
  const attach = async () => {
    const requestId = randomUUID();
    const response = await app.request(
      `http://127.0.0.1${TMUX_SERVERS_API_PATH}/${serverId}/${generation}/sessions/${liveSessionId}/attach`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer owner",
          "Content-Type": "application/json",
          Origin: "tmux-ide://app",
          "X-Tmux-Ide-Request-Id": requestId,
          "X-Tmux-Ide-Expected-Daemon-Instance-Id": generation,
          "X-Tmux-Ide-Host-Client-Id": "host.a",
        },
        body: JSON.stringify({
          version: 1,
          preferredPane: null,
          maxPanes: 24,
          issue: {
            requestId,
            expectedDaemonInstanceId: generation,
            stream: { protocolVersion: PANE_STREAM_PROTOCOL_VERSION, viewerMode: "interactive" },
          },
        }),
      },
    );
    return { status: response.status, body: await response.json() };
  };
  return { attach, counter, run };
}

describe.skipIf(!found).sequential("the first open of a session", () => {
  // Counted, not timed: a process costs 4 to 13 ms, whatever the machine's load,
  // and before settings were batched this open started more than 330.
  //
  // The open itself takes 18. Two things add to that on a slow machine, and
  // neither belongs to it: the daemon looks after its hooks one second after it
  // starts (left out below), and a viewer that did not get attached in time is
  // attached again, for 5 more. That is rare, so one open of three without it
  // is enough, while a step added to the open is in all three.
  it("starts at most 18 tmux processes for 60 panes", async () => {
    let own: string[] = [];
    let run!: Awaited<ReturnType<typeof fixture>>["run"];
    for (let attempt = 0; attempt < 3 && (attempt === 0 || own.length > 18); attempt += 1) {
      const opened = await fixture(60);
      run = opened.run;
      const { result, processes } = await opened.counter.during(opened.attach);
      expect(result.status).toBe(200);
      expect(result.body.issue.status).toBe("issued");
      expect(result.body.inventory.semanticPaneIds).toHaveLength(60);
      own = processes.filter((line) => !line.includes("'show-hooks'"));
    }
    expect(
      own.length,
      own.map((line) => line.replace(/^.*?start_time[^ ]* /su, "")).join("\n"),
    ).toBeLessThanOrEqual(18);
    const stamps = run(
      ...["list-panes", "-s", "-t", "big", "-F"],
      "#{@tmux_ide_pane_id} #{@tmux_ide_window_id} #{@ide_type} #{@ide_role} #{@ide_name} #{@tmux_ide_source_credential_v1}",
    ).split("\n");
    expect(new Set(stamps).size).toBe(60);
    for (const stamp of stamps)
      expect(stamp).toMatch(
        /^pane\.promoted\.[0-9a-f]{20} window\.promoted\.[0-9a-f]{20} shell shell Terminal [\w-]{43}$/u,
      );
  }, 120_000);

  it("opens 200 panes in a deep directory the first time (#1041)", async () => {
    const { attach } = await fixture(200, "deep-directory-name/".repeat(12));
    const { status, body } = await attach();
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.issue.status).toBe("issued");
    expect(body.inventory.semanticPaneIds).toHaveLength(200);
  }, 120_000);

  it("answers 257 panes with the count and the limit, and opens once one is closed", async () => {
    const { attach, run } = await fixture(257);
    const refused = await attach();
    expect(refused.status, JSON.stringify(refused.body)).toBe(413);
    expect(refused.body).toEqual({ error: { code: "too-many-panes", count: 257, limit: 256 } });
    run("kill-window", "-t", "big:64");
    const opened = await attach();
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.inventory.semanticPaneIds).toHaveLength(256);
    expect(opened.body.issue.status).toBe("issued");
  }, 120_000);

  // An unopened session has unstamped panes, so the server-wide catalog has an
  // issue and only the session's own proven inventory can open it. JSON doubles
  // a quote, so that inventory passes 128 KiB long before the pane limit.
  it.each([
    ["200 panes in a deep directory", 200, "deep-directory-name/".repeat(12), ""],
    ["60 panes with 1,000 quotes for a title", 60, undefined, '"'.repeat(1_000)],
    ["100 panes with 900-character titles", 100, undefined, "t".repeat(900)],
  ])(
    "opens %s beside a session that was never opened",
    async (_name, panes, directory, title) => {
      const { attach, run } = await fixture(panes, directory);
      run("new-session", "-d", "-s", "unopened", "exec sleep 600");
      if (title)
        for (const pane of run("list-panes", "-s", "-t", "big", "-F", "#{pane_id}").split("\n"))
          run("select-pane", "-t", pane, "-T", title);
      const { status, body } = await attach();
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.issue?.status, JSON.stringify(body)).toBe("issued");
      expect(body.inventory.semanticPaneIds).toHaveLength(panes);
    },
    120_000,
  );

  // Such a session cannot be opened yet; the answer has to say so, where it was
  // an empty list of panes with status 200.
  it.each([
    [
      "with a window linked twice, beside a session that was never opened",
      ["link-window -d -s big:0 -t big:7", "new-session -d -s unopened"],
      "missing-semantic-stamp",
    ],
    [
      "with a window linked into another session",
      ["new-session -d -s away", "link-window -d -s big:0 -t away:7"],
      "duplicate-runtime-pane-binding",
    ],
    [
      "that is grouped with another",
      ["new-session -d -t big -s big2"],
      "duplicate-runtime-pane-binding",
    ],
  ])(
    "answers why no pane of a session %s is available",
    async (_name, commands, reason) => {
      const { attach, run } = await fixture(8);
      for (const command of commands) run(...command.split(" "));
      const { status, body } = await attach();
      expect(status, JSON.stringify(body)).toBe(503);
      expect(body).toEqual({ error: { code: "panes-unavailable", reason } });
    },
    60_000,
  );
});
