/**
 * A session renamed while a window has it open: by tmux itself (prefix $), so
 * no app can prevent it. The daemon must outlive what the window sends next.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import {
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_REDEEM_PATH,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
} from "@tmux-ide/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createNativeTmuxServerOwner } from "../../lib/tmux-server-owner.ts";
import { createTmuxServerProbe } from "../../lib/tmux-server-registration.ts";
import { TmuxServerOwners } from "../../lib/tmux-server-owners.ts";
import { attachPaneStreamWebSocket } from "../../server/pane-stream-upgrade.ts";

const executable = spawnSync("which", ["tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!executable)("a session renamed while it is open", { timeout: 30_000 }, () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup() {
    const root = realpathSync(mkdtempSync("/tmp/tmux-renamed-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const socket = join(root, "s");
    const tmux = (...args: string[]) =>
      execFileSync(executable, ["-S", socket, "-f", "/dev/null", ...args], {
        cwd: root,
        env: { ...process.env, TMUX: "" },
        encoding: "utf8",
      }).trimEnd();
    tmux("new-session", "-d", "-s", "old", "-n", "one", "cat");
    cleanups.push(() => spawnSync(executable, ["-S", socket, "kill-server"], { stdio: "ignore" }));
    tmux("set-option", "-p", "-t", "=old:", "@tmux_ide_pane_id", "pane.one");
    const server: Server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as { port: number };
    const owners = new TmuxServerOwners({
      probe: createTmuxServerProbe(executable),
      create: async (_registration, scope, observation) => {
        const owner = await createNativeTmuxServerOwner({
          environmentId: "00000000-0000-4000-8000-000000000001",
          ...scope,
          tmuxAuthority: observation.authority,
          stateDirectory: join(root, "state"),
          webSocketUrl: `ws://127.0.0.1:${port}${PANE_STREAM_REDEEM_PATH}`,
        });
        const boundary = attachPaneStreamWebSocket(server, owner.paneStreamRuntime.coordinator);
        cleanups.push(() => boundary.close());
        return owner;
      },
    });
    cleanups.push(() => owners.dispose());
    const scope = await owners.register({ label: "T", selector: { kind: "path", path: socket } });
    const owner = owners.current({ serverId: scope.serverId, generation: scope.generation! });
    const open = async (sessionName: string, form: "rich" | "plain" = "rich") => {
      const requestId = randomUUID();
      const descriptor = await owner.paneStreamRuntime.coordinator.issue(
        {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: sessionName,
          panes: ["pane.one"],
          viewerMode: "interactive",
          // As the app asks for it.
          ...(form === "rich" && {
            terminalDelivery: {
              protocolVersions: [1],
              encodings: ["semantic-v1"],
              richPlacements: false,
            },
          }),
        },
        {
          requestId,
          projectIdentity: sessionName,
          sessionName,
          rendererOrigin: "tmux-ide://app",
          hostClientId: `test-host:${requestId}`,
        },
      );
      const ws = new WebSocket(descriptor.webSocketUrl, [PANE_STREAM_WEBSOCKET_SUBPROTOCOL], {
        origin: "tmux-ide://app",
      });
      cleanups.push(() => ws.terminate());
      const frames: Record<string, unknown>[] = [];
      let closed: { code: number; reason: string } | null = null;
      ws.on("close", (code, reason) => (closed = { code, reason: String(reason) }));
      ws.on("message", (data) => frames.push(JSON.parse(String(data))));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const send = (frame: object) =>
        ws.send(JSON.stringify({ generation: owner.generation, ...frame }));
      ws.send(
        JSON.stringify({
          type: "redeem",
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          ticket: descriptor.redemptionTicket,
          requestId,
          daemonInstanceId: owner.generation,
        }),
      );
      await vi.waitFor(
        () =>
          expect(
            closed !== null || frames.some((f) => /^(seed-batch|terminal-)/u.test(String(f.type))),
          ).toBe(true),
        10_000,
      );
      if (closed) throw new Error(`the stream closed: ${JSON.stringify(closed)}`);
      const receipt = async (type: string, authority: string) => {
        const id = randomUUID();
        send({ type, requestId: id, authority });
        await vi.waitFor(() => expect(frames.find((f) => f.requestId === id)).toBeDefined(), 5_000);
        return frames.find((f) => f.requestId === id)!;
      };
      return { ws, frames, send, receipt, closed: () => closed };
    };
    return { tmux, open, owner };
  }
  type Rig = Awaited<ReturnType<typeof setup>>;

  const holdsInput = async (stream: Awaited<ReturnType<Rig["open"]>>) => {
    stream.send({ type: "presence", state: "foreground" });
    expect(await stream.receipt("authority-request", "input")).toMatchObject({ status: "granted" });
  };

  it("lets the window give up its input after another one asked for the new name", async () => {
    const { tmux, open, owner } = await setup();
    const window = await open("old");
    await holdsInput(window);
    tmux("rename-session", "-t", "=old", "new");
    await open("new").catch(() => undefined);
    // Going Home. The daemon answers, or has closed this stream already.
    window.send({ type: "authority-release", requestId: randomUUID(), authority: "input" });
    window.ws.close();
    // Home reads the sessions, and with that the old name goes.
    await owner.catalog();
    const again = await vi.waitFor(() => open("new"), { timeout: 10_000, interval: 100 });
    await holdsInput(again);
  });

  it("lets the window go when the old name was dropped first", async () => {
    const { tmux, open, owner } = await setup();
    const window = await open("old");
    await holdsInput(window);
    tmux("rename-session", "-t", "=old", "new");
    // Another window reads the sessions; this one's name is gone with its input.
    await owner.catalog();
    window.send({ type: "authority-release", requestId: randomUUID(), authority: "input" });
    await vi.waitFor(() =>
      expect(window.closed()).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    const again = await vi.waitFor(() => open("new"), { timeout: 10_000, interval: 100 });
    await holdsInput(again);
  });

  it("closes a window that says nothing, so another can open the new name", async () => {
    const { tmux, open, owner } = await setup();
    const quiet = await open("old");
    tmux("rename-session", "-t", "=old", "new");
    await owner.catalog();
    const other = await vi.waitFor(() => open("new"), { timeout: 10_000, interval: 100 });
    await holdsInput(other);
    expect(quiet.closed()).toEqual({ code: 1011, reason: "stream-unavailable" });
  });

  it("closes the windows of a session that is really gone", async () => {
    const { tmux, open, owner } = await setup();
    const plain = await open("old", "plain");
    const rich = await open("old");
    tmux("new-session", "-d", "-s", "other", "cat");
    tmux("kill-session", "-t", "=old");
    await owner.catalog();
    await vi.waitFor(() => {
      expect(plain.closed()).toEqual({ code: 1000, reason: "panes-closed" });
      expect(rich.closed()).toEqual({ code: 1011, reason: "stream-unavailable" });
    });
  });

  it("shows the new session when one takes the old name right after the rename", async () => {
    const { tmux, open, owner } = await setup();
    await open("old");
    tmux("rename-session", "-t", "=old", "new");
    tmux("new-session", "-d", "-s", "old", "-n", "one", "cat");
    tmux("set-option", "-p", "-t", "=old:", "@tmux_ide_pane_id", "pane.one");
    await owner.catalog();
    const second = await vi.waitFor(() => open("old"), { timeout: 10_000, interval: 100 });
    await holdsInput(second);
    const type = (data: string) =>
      second.ws.send(
        JSON.stringify({ type: "input", kind: "text", pane: "pane.one", seq: 1, data }),
      );
    type("for the second");
    const text = (name: string) => tmux("capture-pane", "-p", "-t", `=${name}:`);
    await vi.waitFor(() => expect(text("old")).toContain("for the second"));
    expect(text("new")).not.toContain("for the second");
  });

  it("answers a rename that a window sends itself, and then closes every window", async () => {
    const { open } = await setup();
    const quiet = await open("old");
    const window = await open("old");
    await holdsInput(window);
    window.ws.send(
      JSON.stringify({
        type: "semantic-intent",
        operationId: randomUUID(),
        intent: { verb: "workspace.rename", workspaceName: "old", scope: "session", name: "new" },
      }),
    );
    const gone = { code: 1011, reason: "stream-unavailable" };
    await vi.waitFor(() => expect([window.closed(), quiet.closed()]).toEqual([gone, gone]), 5_000);
    expect(window.frames.filter((f) => f.type === "semantic-intent-ack")).toMatchObject([
      { outcome: { status: "applied" } },
    ]);
    await holdsInput(await vi.waitFor(() => open("new"), { timeout: 10_000, interval: 100 }));
  });

  it("renames for the owner while a window elsewhere types in it, and only that", async () => {
    const { tmux, open, owner } = await setup();
    const window = await open("old");
    await holdsInput(window);
    const asOwner = (intent: Parameters<typeof owner.multiplexerBackend.mutate>[0]["intent"]) =>
      owner.multiplexerBackend.mutate(
        { operationId: randomUUID(), expectedDaemonInstanceId: owner.generation, intent },
        undefined,
        undefined,
        true,
      );
    await expect(
      asOwner({ verb: "workspace.pane.kill", workspaceName: "old", semanticPaneId: "pane.one" }),
    ).rejects.toMatchObject({ code: "operation_conflict" });
    expect(window.closed()).toBeNull();
    await expect(
      asOwner({ verb: "workspace.rename", workspaceName: "old", scope: "session", name: "new" }),
    ).resolves.toMatchObject({ outcome: "applied", name: "new" });
    expect(tmux("list-sessions", "-F", "#{session_name}").split("\n")).toContain("new");
    // It is told to open the session again, and gets its input back.
    await vi.waitFor(() =>
      expect(window.closed()).toEqual({ code: 1011, reason: "stream-unavailable" }),
    );
    await holdsInput(await vi.waitFor(() => open("new"), { timeout: 10_000, interval: 100 }));
  });

  /** Another session beside `old`, both saved and seen by the daemon. */
  const beside = async ({ tmux, owner }: Rig, name: string) => {
    tmux("new-session", "-d", "-s", name, "-n", "one", "cat");
    tmux("set-option", "-p", "-t", `=${name}:`, "@tmux_ide_pane_id", "pane.one");
    for (const { liveSessionId } of await owner.catalog()) await owner.openSession(liveSessionId);
    tmux("set-option", "-p", "-t", "=old:", "@tmux_ide_pane_id", "pane.one");
    tmux("set-option", "-p", "-t", `=${name}:`, "@tmux_ide_pane_id", "pane.one");
    await owner.catalog();
  };
  const showsOwnText = async ({ tmux, open }: Rig, name: string, other: string) => {
    const stream = await vi.waitFor(() => open(name), { timeout: 10_000, interval: 100 });
    await holdsInput(stream);
    const data = `typed in ${name}`;
    stream.ws.send(JSON.stringify({ type: "input", kind: "text", pane: "pane.one", seq: 1, data }));
    const text = (session: string) => tmux("capture-pane", "-p", "-t", `=${session}:`);
    await vi.waitFor(() => expect(text(name)).toContain(data));
    if (other) expect(text(other)).not.toContain(data);
  };

  it.each(["tmux", "the daemon"])(
    "opens a session that %s gave the name of an ended one, and has that name once",
    async (by) => {
      const rig = await setup();
      const { tmux, open, owner } = rig;
      await beside(rig, "old-2");
      await open("old");
      const window = await open("old-2");
      tmux("kill-session", "-t", "=old");
      await owner.catalog();
      if (by === "tmux") tmux("rename-session", "-t", "=old-2", "old");
      else
        await owner.multiplexerBackend.mutate(
          {
            operationId: randomUUID(),
            expectedDaemonInstanceId: owner.generation,
            intent: {
              verb: "workspace.rename",
              workspaceName: "old-2",
              scope: "session",
              name: "old",
            },
          },
          undefined,
          undefined,
          true,
        );
      // By the daemon it holds right away, not only after the next list.
      const [live] = by === "tmux" ? await owner.catalog() : [];
      const names = () => owner.workspaceRegistry.list().map((w) => [w.name, w.sessionName]);
      expect(names().filter(([, session]) => session === "old")).toEqual([["old-2", "old"]]);
      expect(names()).toHaveLength(2);
      const { liveSessionId } = live ?? (await owner.catalog())[0]!;
      expect(await owner.openSession(liveSessionId)).toMatchObject({ workspaceName: "old-2" });
      await vi.waitFor(() => expect(window.closed()).toMatchObject({ code: 1011 }));
      await showsOwnText(rig, "old", "");
    },
  );

  it("shows each its own session after two sessions swapped their names", async () => {
    const rig = await setup();
    const { tmux, open, owner } = rig;
    await beside(rig, "two");
    await open("old");
    await open("two");
    tmux("rename-session", "-t", "=old", "between");
    tmux("rename-session", "-t", "=two", "old");
    tmux("rename-session", "-t", "=between", "two");
    await owner.catalog();
    await showsOwnText(rig, "two", "old");
    await showsOwnText(rig, "old", "two");
  });
});
