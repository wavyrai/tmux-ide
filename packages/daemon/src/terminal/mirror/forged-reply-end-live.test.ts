import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
import { OutputBacklogBudget } from "../session-runtime/output-backlog.ts";
import { SessionRuntimeTerminalReplicaOwner } from "../session-runtime/terminal-replica-owner.ts";
import { CAPTURE_HOOK_FORMAT } from "./capture-hook.ts";
import { MirrorControlChannel } from "./control-channel.ts";
import type { MirrorPaneEvent } from "./events.ts";
import { MirrorService } from "./mirror-service.ts";

/**
 * As forged-block-end-live.test.ts, for text read through an ordinary reply:
 * a program prints how tmux would end that reply, for every number and second
 * it may have, and then `%exit`. The reply holds all of it, and the session's
 * control channel stays open.
 */
const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY ?? resolveTmuxExecutable();
const NUMBERS = 1_500;
const SECONDS = 4;

/**
 * Reads "<kind>": prints the forged rows once. Reads "<kind> <number>": floods
 * with the rows for this second and the next numbers, so that the newest rows,
 * which are all that a catch-up asks for, hold the right one.
 */
const PROGRAM = `
const { writeSync } = require("node:fs");
const write = (text) => { const data = Buffer.from(text); for (let at = 0; at < data.length; ) { try { at += writeSync(1, data, at); } catch (error) { if (error.code !== "EAGAIN") throw error; } } };
const forged = (kind) => {
  const now = Math.floor(Date.now() / 1000);
  let rows = "";
  for (let time = now; time < now + ${SECONDS}; time++)
    for (let number = 1; number <= ${NUMBERS}; number++) rows += kind + " " + time + " " + number + " 1\\r\\n";
  return rows + "%exit\\r\\n%output %8 no\\r\\n";
};
process.stdin.on("data", (data) => {
  const [kind, first] = String(data).trim().split(" ");
  const until = Date.now() + 3000;
  while (first && Date.now() < until) {
    const time = Math.floor(Date.now() / 1000);
    let rows = "";
    for (let number = 0; number < 240; number++) rows += kind + " " + time + " " + (Number(first) + number) + " 1\\r\\n";
    write((rows + "%exit\\r\\n").repeat(20));
  }
  write(forged(kind) + "LAST" + kind.slice(1));
});
`;

/** Can be made to miss that a hook will hold up the marker. */
class BlindChannel extends MirrorControlChannel {
  static blind = false;
  static texts = 0;
  override commandInline(
    ...[command, onReply]: Parameters<MirrorControlChannel["commandInline"]>
  ): void {
    super.commandInline(
      BlindChannel.blind ? command.replace(CAPTURE_HOOK_FORMAT, "") : command,
      onReply,
    );
  }
  override commandListTextInline(
    ...args: Parameters<MirrorControlChannel["commandListTextInline"]>
  ): void {
    BlindChannel.texts += 1;
    super.commandListTextInline(...args);
  }
}

describe("a program that prints the end of an ordinary reply", () => {
  let root: string;
  let service: MirrorService;
  let retention: { close(): Promise<void> | void };
  let owners: SessionRuntimeTerminalReplicaOwner[];
  let exits: (string | null)[];
  const args = (...rest: string[]) => ["-S", join(root, "t.sock"), "-f", "/dev/null", ...rest];
  const tmux = (...rest: string[]) => {
    const result = spawnSync(binary, args(...rest), {
      env: { ...process.env, HOME: root, TMUX: "", LC_ALL: "en_US.UTF-8" },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(`tmux ${rest[0]}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const describePane = async () => (await service.describeSession("work")).panes[0]!.semanticPaneId;

  beforeEach(async () => {
    root = mkdtempSync("/tmp/fre-");
    exits = [];
    owners = [];
    BlindChannel.blind = false;
    BlindChannel.texts = 0;
    const program = join(root, "forge.cjs");
    writeFileSync(program, PROGRAM);
    tmux("new-session", "-d", "-s", "holder", "-x", "80", "-y", "24", "cat");
    tmux("set-option", "-g", "history-limit", "9000");
    tmux(
      ...["new-session", "-d", "-s", "work", "-x", "80", "-y", "20"],
      `stty -echo; exec '${process.execPath}' '${program}'`,
    );
    const socketPath = join(root, "t.sock");
    service = new MirrorService({
      executable: binary,
      socketPath,
      configFile: "/dev/null",
      createIo: (session, handlers) =>
        new BlindChannel({
          executable: binary,
          socketPath,
          configFile: "/dev/null",
          session,
          handlers: {
            ...handlers,
            onExit: (reason) => {
              exits.push(reason);
              handlers.onExit(reason);
            },
          },
        }),
    });
    retention = await service.retainSession("work");
  });
  afterEach(async () => {
    await Promise.allSettled(owners.map((owner) => owner.dispose()));
    await retention?.close();
    await service?.dispose().catch(() => undefined);
    spawnSync(binary, args("kill-server"));
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["%end", false],
    ["%error", false],
    ["%end", true],
  ])(
    "is read as text by a stream cut (%s, a hook after each capture: %s)",
    async (kind, hook) => {
      if (hook) tmux("set-hook", "-g", "after-capture-pane", "display-message -p 'from a hook'");
      const events: MirrorPaneEvent[] = [];
      const subscription = await service.subscribe({
        session: "work",
        semanticPaneId: await describePane(),
        nativeBootstrap: false,
        onEvent: (event) => events.push(event),
      });
      await vi.waitFor(() => expect(events.some(({ type }) => type === "seed")).toBe(true));
      for (let round = 0; round < 4; round++) {
        tmux("send-keys", "-t", "work", kind, "Enter");
        await vi.waitFor(
          () => expect(tmux("capture-pane", "-p", "-t", "work")).toContain(`LAST${kind.slice(1)}`),
          { timeout: 10_000, interval: 10 },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        events.length = 0;
        expect(subscription.requestStreamCut!(NUMBERS * SECONDS)).toBe(true);
        await vi.waitFor(
          () => expect(exits.length > 0 || events.some(({ type }) => type === "cut")).toBe(true),
          { timeout: 5_000, interval: 10 },
        );
        expect(exits).toEqual([]);
        const event = events.find(({ type }) => type === "cut");
        const cut = event?.type === "cut" ? event.cut : null;
        const text = Buffer.from(cut!.seed.data).toString();
        expect(text).toMatch(
          new RegExp(`%exit\\s+%output %8 no\\s+LAST${kind.slice(1)}\\s*$`, "u"),
        );
        expect(text.match(/%(?:end|error) \d+ \d+ 1/gu)!.length).toBeGreaterThan(5_900);
        expect(text).not.toContain("from a hook");
        if (round === 3) break;
        tmux("send-keys", "-R", "-t", "work");
      }
      await subscription.close();
      expect(tmux("list-clients", "-t", "work", "-F", "#{client_control_mode}")).toBe("1");
    },
    60_000,
  );

  it("keeps the channel open through a real flood", async () => {
    let cuts = 0;
    const subscribe = service.subscribe.bind(service);
    // A viewer that takes text only, as on a stock tmux.
    vi.spyOn(service, "subscribe").mockImplementation((request) =>
      subscribe({
        ...request,
        nativeBootstrap: false,
        onEvent: (event) => {
          if (event.type === "cut" && event.cut) cuts += 1;
          request.onEvent(event);
        },
      }),
    );
    // One queued byte is too many: the replica catches up again and again.
    const owner = new SessionRuntimeTerminalReplicaOwner(
      randomUUID(),
      "work",
      await describePane(),
      service,
      {
        incarnation: randomUUID(),
        initialRevision: 0,
        backlogBudget: new OutputBacklogBudget(0, undefined, 100),
      },
    );
    owners.push(owner);
    await (await owner.subscribe(() => undefined)).close();
    const viewer = await owner.subscribe(() => undefined);
    // The number of a command that tmux runs now.
    const guard = spawnSync(binary, args("-C", "display-message", "-p", "x"), { encoding: "utf8" });
    const number = /^%begin \d+ (\d+) /mu.exec(guard.stdout)![1]!;
    tmux("send-keys", "-t", "work", `%end ${number}`, "Enter");
    const screen = async () => {
      let state: TerminalReplicaSnapshot | null = null;
      const late = await owner.subscribe((update) => {
        if (update.type === "terminal.seed") state = update.snapshot;
      });
      await late.close();
      return state!.grid.map((row) =>
        row.cells
          .map((cell) => cell.grapheme || " ")
          .join("")
          .trimEnd(),
      );
    };
    await vi.waitFor(
      async () => {
        if (exits.length === 0) expect(await screen()).toContain("LASTend");
      },
      { timeout: 60_000, interval: 100 },
    );
    expect(exits).toEqual([]);
    expect(cuts).toBeGreaterThan(0);
    expect((await screen()).slice(-3)).toEqual(["%exit", "%output %8 no", "LASTend"]);
    await viewer.close();
  }, 90_000);

  /** A pane beside the first that prints ten times a second, and its longest silence. */
  const neighbour = async () => {
    tmux("split-window", "-t", "work", "while :; do echo tick; sleep 0.1; done");
    await vi.waitFor(async () =>
      expect((await service.describeSession("work")).panes).toHaveLength(2),
    );
    const { panes } = await service.describeSession("work");
    let last = performance.now();
    let longest = 0;
    const heard = () => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    };
    await service.subscribe({
      session: "work",
      semanticPaneId: panes[1]!.semanticPaneId,
      nativeBootstrap: false,
      onEvent: ({ type }) => void (type === "delta" && heard()),
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    longest = 0;
    return () => {
      heard();
      return longest;
    };
  };
  const cutOf = async (events: MirrorPaneEvent[], timeout: number) => {
    await vi.waitFor(
      () => expect(events.some(({ type }) => type === "cut" || type === "closed")).toBe(true),
      { timeout, interval: 10 },
    );
    return events.find(({ type }) => type === "cut" || type === "closed");
  };
  const open = async () => {
    const events: MirrorPaneEvent[] = [];
    const subscription = await service.subscribe({
      session: "work",
      semanticPaneId: await describePane(),
      nativeBootstrap: false,
      onEvent: (event) => events.push(event),
    });
    await vi.waitFor(
      () => expect(events.some(({ type }) => type === "seed" || type === "fault")).toBe(true),
      { timeout: 10_000, interval: 10 },
    );
    expect(events.filter(({ type }) => type === "fault")).toEqual([]);
    events.length = 0;
    return { events, subscription };
  };
  const leftMarker = () => tmux("show-options", "-pqv", "-t", "work", "@tmux_ide_read_operation");

  it("does not hold up the other panes for a user's slow hook", async () => {
    const silence = await neighbour();
    const { events, subscription } = await open();
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 3'");
    for (let round = 0; round < 3; round++) {
      events.length = 0;
      expect(subscription.requestStreamCut!(1_000)).toBe(true);
      expect(await cutOf(events, 1_000)).toEqual({ type: "cut", cut: null, unavailable: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(silence()).toBeLessThan(1_000);
    expect(BlindChannel.texts).toBe(0);
    expect(exits).toEqual([]);
  }, 30_000);

  it("keeps the channel open when six panes flood and a hook waits", async () => {
    const go = join(root, "go");
    const flood = `until [ -e '${go}' ]; do sleep 0.05; done; exec yes 'a line of a flood'`;
    for (let pane = 0; pane < 6; pane++) {
      tmux("split-window", "-t", "work", flood);
      tmux("select-layout", "-t", "work", "tiled");
    }
    await vi.waitFor(async () =>
      expect((await service.describeSession("work")).panes).toHaveLength(7),
    );
    const { panes } = await service.describeSession("work");
    const viewers = await Promise.all(
      panes.slice(1).map(async ({ semanticPaneId }) => {
        const seen = { seeded: false, bytes: 0, refused: 0, cuts: 0 };
        const subscription = await service.subscribe({
          session: "work",
          semanticPaneId,
          nativeBootstrap: false,
          onEvent: (event) => {
            if (event.type === "seed") seen.seeded = true;
            if (event.type === "delta") seen.bytes += event.data.byteLength;
            if (event.type !== "cut") return;
            if (event.cut) seen.cuts += 1;
            else if (event.unavailable) seen.refused += 1;
          },
        });
        return { seen, subscription };
      }),
    );
    await vi.waitFor(() => expect(viewers.every(({ seen }) => seen.seeded)).toBe(true));
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 1'");
    for (const { seen } of viewers) seen.bytes = 0;
    writeFileSync(go, "");
    // Longer than the hook's answer is remembered, so tmux is asked again.
    const until = performance.now() + 7_000;
    while (performance.now() < until && exits.length === 0) {
      for (const { subscription } of viewers) subscription.requestStreamCut!(1_000);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(exits).toEqual([]);
    expect(BlindChannel.texts).toBe(0);
    for (const { seen } of viewers) {
      expect(seen.bytes).toBeGreaterThan(0);
      expect(seen.refused).toBeGreaterThan(0);
      expect(seen.cuts).toBe(0);
    }
  }, 60_000);

  it("closes the channel once for a hook that never returns, and does not try again", async () => {
    BlindChannel.blind = true;
    const first = await open();
    // Longer than this test may take. The server ends only when the hook has.
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 70'");
    const from = performance.now();
    expect(first.subscription.requestStreamCut!(1_000)).toBe(true);
    await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 10_000, interval: 10 });
    expect(performance.now() - from).toBeGreaterThan(4_500);
    expect(performance.now() - from).toBeLessThan(8_000);
    // The read could not clean up; the pane must get its picture all the same.
    expect(leftMarker()).not.toBe("");
    await retention.close();
    retention = await service.retainSession("work");
    const second = await open();
    for (let round = 0; round < 3; round++) {
      second.events.length = 0;
      expect(second.subscription.requestStreamCut!(1_000)).toBe(true);
      expect(await cutOf(second.events, 1_000)).toEqual({
        type: "cut",
        cut: null,
        unavailable: true,
      });
    }
    expect(BlindChannel.texts).toBe(1);
    expect(exits).toHaveLength(1);
  }, 60_000);

  it("shows the pane again after a detach during a slow read", async () => {
    BlindChannel.blind = true;
    const first = await open();
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 2'");
    expect(first.subscription.requestStreamCut!(1_000)).toBe(true);
    await vi.waitFor(() => expect(leftMarker()).not.toBe(""));
    tmux("detach-client", "-s", "work");
    await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5_000, interval: 10 });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(leftMarker()).not.toBe("");
    await retention.close();
    retention = await service.retainSession("work");
    const left = leftMarker();
    await open();
    // The capture can't know that nobody waits with this mark any more.
    expect(leftMarker()).toBe(left);
  }, 30_000);

  it("shows the pane while another reader waits for a hook, and leaves its text alone", async () => {
    tmux("send-keys", "-t", "work", "%end", "Enter");
    await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", "work")).toContain("LASTend"));
    tmux("set-hook", "-g", "after-capture-pane", "run-shell 'sleep 2'");
    // Where the observer's hook reads whose capture it was.
    const seen = "set-option -gF @seen_mark '#{@tmux_ide_read_operation}'";
    tmux("set-hook", "-ga", "after-capture-pane", seen);
    const reader = spawn(
      binary,
      args(
        ...["set-option", "-p", "-t", "work", "@tmux_ide_read_operation", "of-another-reader", ";"],
        ...["capture-pane", "-p", "-t", "work"],
      ),
      { env: { ...process.env, HOME: root, TMUX: "" }, stdio: ["ignore", "pipe", "inherit"] },
    );
    let text = "";
    reader.stdout.on("data", (data) => (text += String(data)));
    const ended = new Promise<number | null>((resolve) => reader.once("close", resolve));
    await vi.waitFor(() => expect(leftMarker()).toBe("of-another-reader"));
    const from = performance.now();
    await open();
    expect(performance.now() - from).toBeLessThan(1_500);
    expect(reader.exitCode).toBeNull();
    expect(await ended).toBe(0);
    expect(tmux("show-options", "-gqv", "@seen_mark")).toBe("of-another-reader");
    expect(text).toMatch(/%exit\n%output %8 no\nLASTend\s*$/u);
  }, 30_000);
});
