import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, type TestContext } from "vitest";
import {
  PANE_STREAM_PROTOCOL_VERSION,
  tmuxServerPaneStreamPath,
  TMUX_SERVERS_API_PATH,
} from "@tmux-ide/contracts";
import { skipWithoutTerminals } from "../../test-support/free-terminals.ts";
import { createTmuxProcessCounter } from "../../test-support/tmux-process-counter.ts";
import { REFUSAL_HEADER } from "../command-center/resources/terminal-runtime-inventory.ts";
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
async function fixture(
  context: TestContext,
  panes: number,
  directory = "a-project-directory-of-usual-length",
) {
  skipWithoutTerminals(context, panes);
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
    // Again on the way: another run may be taking them at the same time.
    skipWithoutTerminals(context, left);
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
    const refusal = response.headers.get(REFUSAL_HEADER);
    return { status: response.status, refusal, body: await response.json() };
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
  it("starts at most 18 tmux processes for 60 panes", async (context) => {
    let own: string[] = [];
    let run!: Awaited<ReturnType<typeof fixture>>["run"];
    for (let attempt = 0; attempt < 3 && (attempt === 0 || own.length > 18); attempt += 1) {
      const opened = await fixture(context, 60);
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

  it("opens 200 panes in a deep directory the first time (#1041)", async (context) => {
    const { attach } = await fixture(context, 200, "deep-directory-name/".repeat(12));
    const { status, body } = await attach();
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.issue.status).toBe("issued");
    expect(body.inventory.semanticPaneIds).toHaveLength(200);
  }, 120_000);

  it("answers 257 panes with the count and the limit, and opens once one is closed", async (context) => {
    const { attach, run } = await fixture(context, 257);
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
  it.for([
    ["200 panes in a deep directory", 200, "deep-directory-name/".repeat(12), ""],
    ["60 panes with 1,000 quotes for a title", 60, undefined, '"'.repeat(1_000)],
    ["100 panes with 900-character titles", 100, undefined, "t".repeat(900)],
  ] as const)(
    "opens %s beside a session that was never opened",
    async ([, panes, directory, title], context) => {
      const { attach, run } = await fixture(context, panes, directory);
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

  it.for([[], ["new-session -d -s unopened"]])(
    "opens a session with one window linked twice, and %j",
    async (others, context) => {
      const { attach, run } = await fixture(context, 8);
      for (const command of ["link-window -d -s big:0 -t big:7", ...others])
        run(...command.split(" "));
      const opened = await attach();
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      expect(opened.body.issue?.status, JSON.stringify(opened.body)).toBe("issued");
      expect(opened.body.inventory.semanticPaneIds).toHaveLength(8);
      // Closing one link leaves the window, and the session opens as before.
      run("unlink-window", "-t", "big:0");
      const again = await attach();
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.inventory.semanticPaneIds).toHaveLength(8);
    },
    60_000,
  );

  // Two viewers would size a shared window against each other: such a session
  // cannot be opened yet. The answer is an empty list, on which released apps
  // stop, and says why in a header. It is no fault of any other session.
  const expectRefused = (
    answer: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["attach"]>>,
  ) =>
    expect(answer, JSON.stringify(answer.body)).toMatchObject({
      status: 200,
      refusal: "shares-windows",
      body: { inventory: { semanticPaneIds: [], windows: [] }, selection: null, issue: null },
    });
  it.for([
    [
      "with a window linked into another session",
      ["new-session -d -s other", "link-window -d -s big:0 -t other:7"],
      ["unlink-window -t other:7"],
    ],
    ["that is grouped with another", ["new-session -d -t big -s other"], ["kill-session -t other"]],
    [
      "that is grouped, beside a session that was never opened",
      ["new-session -d -t big -s other", "new-session -d -s unopened"],
      ["kill-session -t other"],
    ],
  ] as const)(
    "refuses a session %s until that ends",
    async ([, commands, end], context) => {
      const { attach, run } = await fixture(context, 8);
      for (const command of commands) run(...command.split(" "));
      expectRefused(await attach());
      for (const command of end) run(...command.split(" "));
      const opened = await attach();
      expect(opened.refusal).toBeNull();
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      expect(opened.body.issue?.status, JSON.stringify(opened.body)).toBe("issued");
    },
    60_000,
  );

  it.for([
    ["first", false],
    ["next", true],
  ] as const)(
    "opens a session the %s time while two others share windows",
    async ([, before], context) => {
      const { attach, run } = await fixture(context, 8);
      if (before) expect((await attach()).status).toBe(200);
      run("new-session", "-d", "-s", "one", "exec sleep 600");
      run("new-session", "-d", "-t", "one", "-s", "two");
      const { status, body } = await attach();
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.issue?.status, JSON.stringify(body)).toBe("issued");
      expect(body.inventory.semanticPaneIds).toHaveLength(8);
    },
    60_000,
  );

  it("refuses a session that is grouped after it was opened", async (context) => {
    const { attach, run } = await fixture(context, 8);
    expect((await attach()).status).toBe(200);
    run("new-session", "-d", "-t", "big", "-s", "other");
    expectRefused(await attach());
  }, 60_000);
});
