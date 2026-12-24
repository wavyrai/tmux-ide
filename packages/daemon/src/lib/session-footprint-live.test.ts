/**
 * #548: what a tmux session a person made by hand looks like after tmux-ide
 * read it, opened it, and went away. A real daemon and a real tmux on a
 * private socket; the updater's border pass runs here directly.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  TmuxServersResourceSchemaZ,
} from "@tmux-ide/contracts";
import { createTmuxServerClient } from "@tmux-ide/daemon-client/tmux-server-client";
import { enforcePaneChromeWindows, listAdoptedSessions } from "../tui/chrome/updater.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "./daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "./workspace-registry.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!executable).sequential("footprint in a hand-made session", () => {
  const root = mkdtempSync("/tmp/tmux-footprint-");
  const socket = join(root, "t.sock");
  const tmux = executable ? realpathSync(executable) : "";
  const ownerToken = `fixture-${randomUUID()}`;
  const saved = new Map<string, string | undefined>();
  let handle: EmbeddedDaemonHandle | null = null;

  const run = (...args: string[]) =>
    execFileSync(tmux, ["-S", socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { ...process.env, TMUX: "" },
    }).trimEnd();
  const lines = (text: string) => text.split("\n").filter(Boolean);

  /** Every option set on the session, its windows and its panes, one per line. */
  const options = (session: string): string[] => [
    ...lines(run("show-options", "-t", session)).map((line) => `session ${line}`),
    ...lines(run("list-windows", "-t", session, "-F", "#{window_id}")).flatMap((id) =>
      lines(run("show-options", "-w", "-t", id)).map((line) => `window ${id} ${line}`),
    ),
    ...lines(run("list-panes", "-s", "-t", session, "-F", "#{pane_id}")).flatMap((id) =>
      lines(run("show-options", "-p", "-t", id)).map((line) => `pane ${id} ${line}`),
    ),
  ];
  /** Options tmux itself acts on. A `@name` option is a label nothing draws. */
  const visible = (session: string) =>
    options(session).filter((line) => !/^(session|window @\d+|pane %\d+) @/u.test(line));

  const connect = async () => {
    const response = await fetch(`${handle!.apiBaseUrl}/api/v1/tmux-servers`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const server = TmuxServersResourceSchemaZ.parse(await response.json()).servers[0]!;
    const scope = { serverId: server.serverId, generation: server.generation! };
    const client = createTmuxServerClient(
      {
        baseUrl: handle!.apiBaseUrl,
        ownerToken,
        hostClientId: `footprint:${randomUUID()}`,
        origin: "tmux-ide://app",
        timeoutMs: 10_000,
      },
      scope,
    );
    return { client, scope };
  };

  beforeAll(async () => {
    for (const [key, value] of Object.entries({
      TMUX: `${socket},0,0`,
      TMUX_IDE_RUNTIME_MODE: "test",
      TMUX_IDE_CLEANUP_TOKEN: randomUUID(),
      TMUX_IDE_HOME: root,
      TMUX_IDE_REGISTRY_DIR: join(root, "registry"),
      TMUX_IDE_DAEMON_INFO_DIR: join(root, "daemon"),
      TMUX_IDE_SETTINGS_DIR: join(root, "settings"),
      TMUX_IDE_CONFIG: join(root, "config.json"),
      TMUX_IDE_TMUX_SOCKET_PATH: socket,
      TMUX_IDE_TMUX_SOCKET_NAME: undefined,
    })) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const session of ["work", "other"]) {
      run("new-session", "-d", "-s", session, "-x", "120", "-y", "40", "exec sleep 300");
      run("split-window", "-d", "-t", session, "exec sleep 300");
      run("new-window", "-d", "-t", session, "exec sleep 300");
    }
    run("set-option", "-t", "work", "status-interval", "7");
    _setDefaultWorkspaceRegistryForTests(
      new WorkspaceRegistry({
        dir: join(root, "registry"),
        listSessions: () => lines(run("list-sessions", "-F", "#{session_name}")),
      }),
    );
  }, 30_000);

  afterAll(async () => {
    await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
    _setDefaultWorkspaceRegistryForTests(null);
    spawnSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("listing a machine changes no session; opening one adds only labels, in that session", async () => {
    const work = options("work");
    const other = options("other");
    handle = await startEmbeddedDaemon({
      bindHostname: "127.0.0.1",
      authToken: null,
      localBypassToken: ownerToken,
      silent: true,
    });
    const { client, scope } = await connect();
    const listed = await client.sessions();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(options("work")).toEqual(work);
    expect(options("other")).toEqual(other);

    const session = listed.sessions.find((entry) => entry.sessionName === "work")!;
    const opened = await client.openSession(session.liveSessionId);
    const inventory = await client.inventory(opened.workspaceName);
    const issued = await client.issuePaneStream(
      randomUUID(),
      {
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        workspaceName: opened.workspaceName,
        panes: [...inventory.resource.semanticPaneIds],
        viewerMode: "interactive",
      },
      session.liveSessionId,
    );
    if (issued.status !== "issued") throw new Error(JSON.stringify(issued));
    const ws = new WebSocket(issued.descriptor.webSocketUrl, [PANE_STREAM_WEBSOCKET_SUBPROTOCOL], {
      origin: "tmux-ide://app",
    });
    const frames: { type: string }[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({
        type: "redeem",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        ticket: issued.descriptor.redemptionTicket,
        requestId: issued.descriptor.requestId,
        daemonInstanceId: scope.generation,
      }),
    );
    await vi.waitFor(() => expect(frames.some((frame) => frame.type === "seed-batch")).toBe(true), {
      timeout: 10_000,
    });
    const before = work.filter((line) => !line.includes(" @"));
    expect(visible("work")).toEqual(before);
    expect(options("other")).toEqual(other);

    // The updater runs beside an app-made or adopted session, and this one
    // carries the enrolment label too. It must not draw borders here.
    expect(listAdoptedSessions()).toContain("work");
    enforcePaneChromeWindows(listAdoptedSessions());
    expect(visible("work")).toEqual(before);

    // The labels are what a restarted daemon recognizes the panes by.
    const ids = () => run("list-panes", "-s", "-t", "work", "-F", "#{@tmux_ide_pane_id}");
    const stamped = ids();
    expect(lines(stamped)).toHaveLength(3);
    ws.close();
    client.dispose();
    await handle.stop({ gracefulMs: 100 });
    handle = null;
    expect(ids()).toBe(stamped);
    expect(visible("work")).toEqual(before);
  }, 60_000);
});
