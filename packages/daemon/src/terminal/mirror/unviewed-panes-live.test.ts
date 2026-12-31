import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalTerminalReplicaUpdate } from "@tmux-ide/contracts";
import {
  PARK_AFTER_MS,
  SessionRuntimeTerminalReplicaOwner,
} from "../session-runtime/terminal-replica-owner.ts";
import { SYSTEM_SESSION_RUNTIME_SCHEDULER } from "../session-runtime/runtime-scheduler.ts";
import { MirrorControlChannel } from "./control-channel.ts";
import { MirrorService } from "./mirror-service.ts";

const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * #1062 against real tmux: a pane nobody views sends the daemon nothing, still
 * runs at full speed and keeps its title, and opens complete.
 */
describe.skipIf(!binary)("panes nobody views", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let socket: string;
  let mirror: MirrorService;
  let observed: Map<string, number>;
  let owners: SessionRuntimeTerminalReplicaOwner[];
  let parkTimers: (() => void)[];

  const tmux = (...args: string[]) =>
    execFileSync(binary!, ["-L", socket, "-f", "/dev/null", ...args], {
      env,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024 * 1024,
    }).trimEnd();
  const createPane = (session: string, command: string) => {
    const pane = tmux(
      ...["new-session", "-d", "-s", session, "-x", "60", "-y", "10"],
      ...["-P", "-F", "#{pane_id}", command],
    );
    tmux("set-option", "-t", session, "status", "off");
    return pane;
  };
  const semanticPanes = async (session: string) =>
    (await mirror.describeSession(session)).panes.map((pane) => pane.semanticPaneId);
  const outputs = (pane: string) => observed.get(pane) ?? 0;
  const ownerFor = (session: string, pane: string) => {
    const owner = new SessionRuntimeTerminalReplicaOwner(randomUUID(), session, pane, mirror, {
      incarnation: `${session}:0`,
      initialRevision: 0,
      scheduler: {
        ...SYSTEM_SESSION_RUNTIME_SCHEDULER,
        timer: (task, delayMs) => {
          if (delayMs !== PARK_AFTER_MS)
            return SYSTEM_SESSION_RUNTIME_SCHEDULER.timer(task, delayMs);
          let cancelled = false;
          parkTimers.push(() => {
            if (!cancelled) task();
          });
          return { cancel: () => (cancelled = true) };
        },
      },
    });
    owners.push(owner);
    return owner;
  };
  /** Every row the replica holds, oldest first, without trailing blanks. */
  const rowsOf = (update: CanonicalTerminalReplicaUpdate) => {
    if (update.type !== "terminal.seed") throw new Error(`unexpected ${update.type}`);
    const text = (row: { cells: readonly { grapheme: string }[] }) =>
      row.cells
        .map((cell) => cell.grapheme || " ")
        .join("")
        .trimEnd();
    const rows = [...update.snapshot.history, ...update.snapshot.grid].map(text);
    while (rows.at(-1) === "") rows.pop();
    return rows;
  };
  const tmuxRows = (pane: string) =>
    tmux("capture-pane", "-p", "-t", pane, "-S", "-", "-E", "-")
      .split("\n")
      .map((row) => row.trimEnd());
  /** What a viewer that opens now is shown first and complete. */
  const shown = async (owner: SessionRuntimeTerminalReplicaOwner) => {
    const seeds: CanonicalTerminalReplicaUpdate[] = [];
    const viewer = await owner.subscribe((update) => {
      if (update.type === "terminal.seed" && !owner.stale) seeds.push(update);
    });
    await vi.waitFor(() => expect(seeds.length).toBeGreaterThan(0), { timeout: 5000 });
    return { viewer, rows: rowsOf(seeds.at(-1)!) };
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tmux-unviewed-"));
    env = { ...process.env, HOME: root, TMUX: "", TERM: "xterm-256color" };
    socket = `zz-unviewed-${process.pid}-${randomUUID().slice(0, 8)}`;
    observed = new Map();
    owners = [];
    parkTimers = [];
    mirror = new MirrorService({
      executable: binary!,
      socketName: socket,
      configFile: "/dev/null",
      onOutputObserved: (_session, pane) => observed.set(pane, (observed.get(pane) ?? 0) + 1),
      createIo: (session, handlers) =>
        new MirrorControlChannel({
          executable: binary!,
          socketName: socket,
          configFile: "/dev/null",
          session,
          handlers,
        }),
    });
  });
  afterEach(async () => {
    await Promise.allSettled(owners.map((owner) => owner.dispose()));
    await mirror.dispose();
    spawnSync(binary!, ["-L", socket, "kill-server"], { env });
    rmSync(root, { recursive: true, force: true });
  });

  it("send nothing, also beside a viewed pane, and send again when viewed", async () => {
    const viewed = createPane("mixed", "cat");
    const unviewed = tmux(...["new-window", "-d", "-t", "mixed", "-P", "-F", "#{pane_id}", "cat"]);
    const layout = await mirror.subscribeLayout("mixed", () => {});
    const [first, second] = await semanticPanes("mixed");
    const owner = ownerFor("mixed", first!);
    const { viewer } = await shown(owner);
    observed.clear();
    for (const pane of [viewed, unviewed]) tmux("send-keys", "-t", pane, "hello", "Enter");
    await vi.waitFor(() => expect(outputs(first!)).toBeGreaterThan(0));
    await delay(300);
    expect(outputs(second!)).toBe(0);

    const other = await shown(ownerFor("mixed", second!));
    expect(other.rows).toEqual(tmuxRows(unviewed));
    tmux("send-keys", "-t", unviewed, "again", "Enter");
    await vi.waitFor(() => expect(outputs(second!)).toBeGreaterThan(0));
    await other.viewer.close();
    await viewer.close();
    await layout.close();
  });

  it("leave a viewed pane running when its window is split", async () => {
    const viewed = createPane("split", "cat");
    const layout = await mirror.subscribeLayout("split", () => {});
    const [first] = await semanticPanes("split");
    const { viewer } = await shown(ownerFor("split", first!));
    const late = tmux("split-window", "-d", "-t", "split", "-P", "-F", "#{pane_id}", "cat");
    await vi.waitFor(async () => expect(await semanticPanes("split")).toHaveLength(2));
    await delay(300);
    // The new size alone lets the pane go on. The first output causes a sync
    // that changes no size, so the second shows whether that one paused it.
    for (const text of ["hello", "again"]) {
      observed.clear();
      for (const pane of [viewed, late]) tmux("send-keys", "-t", pane, text, "Enter");
      await vi.waitFor(() => expect(outputs(first!)).toBeGreaterThan(0));
      await delay(300);
      expect([...observed.keys()]).toEqual([first]);
    }
    await viewer.close();
    await layout.close();
  });

  it("a pane created later goes quiet too", async () => {
    createPane("later", "cat");
    const layout = await mirror.subscribeLayout("later", () => {});
    await semanticPanes("later");
    const late = tmux("split-window", "-d", "-t", "later", "-P", "-F", "#{pane_id}", "cat");
    await vi.waitFor(async () => expect(await semanticPanes("later")).toHaveLength(2));
    await delay(300);
    observed.clear();
    tmux("send-keys", "-t", late, "hello", "Enter");
    await delay(400);
    expect([...observed.values()]).toEqual([]);
    await layout.close();
  });

  it("keep their title and process name current", async () => {
    const pane = createPane("titles", "cat");
    const layout = await mirror.subscribeLayout("titles", () => {});
    await semanticPanes("titles");
    const name = async () => (await mirror.describeSession("titles")).panes[0]!.displayName;
    // Past the reads that follow the start: only the name's own notice is left.
    await delay(1500);
    for (const title of ["building docs", "running tests"]) {
      writeFileSync(
        tmux("display-message", "-p", "-t", pane, "#{pane_tty}"),
        `\x1b]2;${title}\x07`,
      );
      await vi.waitFor(async () => expect(await name()).toBe(title), { timeout: 3000 });
      await delay(1500);
    }
    tmux("set-option", "-p", "-t", pane, "@ide_name", "chosen name");
    await vi.waitFor(async () => expect(await name()).toBe("chosen name"), { timeout: 3000 });
    await layout.close();
  }, 20_000);

  it("do not keep a silent viewed pane from showing its new name", async () => {
    const viewed = createPane("rename", "cat");
    tmux("new-window", "-d", "-t", "rename", "cat");
    const layout = await mirror.subscribeLayout("rename", () => {});
    const [first] = await semanticPanes("rename");
    const { viewer } = await shown(ownerFor("rename", first!));
    await delay(1500);
    tmux("select-pane", "-t", viewed, "-T", "quiet rename");
    const name = async () =>
      (await mirror.describeSession("rename")).panes.find((pane) => pane.semanticPaneId === first)!
        .displayName;
    await vi.waitFor(async () => expect(await name()).toBe("quiet rename"), { timeout: 3000 });
    await viewer.close();
    await layout.close();
  }, 20_000);

  it("run as fast as with no client", async () => {
    const done = join(root, "done");
    const script = join(root, "burst.sh");
    writeFileSync(script, `read go\nseq 1 200000\necho end > ${quote(done)}\ncat\n`);
    const time = async (pane: string) => {
      rmSync(done, { force: true });
      const started = performance.now();
      tmux("send-keys", "-t", pane, "Enter");
      await vi.waitFor(() => expect(existsSync(done)).toBe(true), { timeout: 15_000, interval: 5 });
      return performance.now() - started;
    };
    const alone = await time(createPane("alone", `sh ${quote(script)}`));
    const pane = createPane("watched", `sh ${quote(script)}`);
    const layout = await mirror.subscribeLayout("watched", () => {});
    const [semantic] = await semanticPanes("watched");
    observed.clear();
    const unviewed = await time(pane);
    expect(outputs(semantic!)).toBe(0);
    // Far below a stalled pane, wide enough for a busy machine.
    expect(unviewed).toBeLessThan(alone * 2 + 250);
    await layout.close();
  });

  it("open complete after a long pause, with every line tmux still has", async () => {
    const pane = createPane("history", "sh -c 'read go; seq 1 1500; cat'");
    const layout = await mirror.subscribeLayout("history", () => {});
    const [semantic] = await semanticPanes("history");
    const owner = ownerFor("history", semantic!);
    await (await shown(owner)).viewer.close();
    for (const park of parkTimers.splice(0)) park();
    expect(owner.parked).toBe(true);
    observed.clear();
    tmux("send-keys", "-t", pane, "Enter");
    await vi.waitFor(() => expect(tmuxRows(pane).at(-1)).toBe("1500"));
    await delay(200);
    expect(outputs(semantic!)).toBe(0);
    const returned = await shown(owner);
    const fresh = await shown(ownerFor("history", semantic!));
    const expected = tmuxRows(pane);
    expect(returned.rows).toEqual(expected);
    expect(fresh.rows).toEqual(expected);
    await returned.viewer.close();
    await fresh.viewer.close();
    await layout.close();
  });

  it("end like tmux when opened and left while a flood runs", async () => {
    const pane = createPane("flood", "sh -c 'read go; seq 1 600000; echo last; cat'");
    const layout = await mirror.subscribeLayout("flood", () => {});
    const [semantic] = await semanticPanes("flood");
    const owner = ownerFor("flood", semantic!);
    tmux("send-keys", "-t", pane, "Enter");
    const running = () => tmux("capture-pane", "-p", "-t", pane).includes("last") === false;
    let switches = 0;
    while (running() && switches < 200) {
      const viewer = await owner.subscribe(() => {});
      await delay(switches % 3 === 0 ? 30 : 0);
      await viewer.close();
      for (const park of parkTimers.splice(0)) park();
      switches += 1;
    }
    expect(switches).toBeGreaterThan(2);
    await vi.waitFor(() => expect(tmuxRows(pane).at(-1)).toBe("last"), { timeout: 20_000 });
    // Left during the flood and returned after it; then a viewer that stays.
    for (const park of parkTimers.splice(0)) park();
    const { viewer, rows } = await shown(owner);
    const expected = tmuxRows(pane);
    expect(rows).toEqual(expected.slice(-rows.length));
    expect(rows.length).toBe(expected.length);
    tmux("send-keys", "-t", pane, "after", "Enter");
    await vi.waitFor(() => expect(outputs(semantic!)).toBeGreaterThan(0));
    await viewer.close();
    await layout.close();
  }, 60_000);

  it("lose and repeat no line when opened and left many times during output", async () => {
    const stop = join(root, "stop");
    const script = join(root, "count.cjs");
    writeFileSync(
      script,
      `const fs=require("fs");let n=0;const t=setInterval(()=>{let s="";for(let i=0;i<5;i++)s+="n"+(++n)+"\\r\\n";process.stdout.write(s);if(fs.existsSync(${JSON.stringify(stop)})){clearInterval(t);process.stdout.write("last\\r\\n");setInterval(()=>{},1e6);}},5);`,
    );
    createPane("keep", "cat");
    tmux("set-option", "-g", "history-limit", "50000");
    const pane = createPane("count", `${quote(process.execPath)} ${quote(script)}`);
    const layout = await mirror.subscribeLayout("count", () => {});
    const [semantic] = await semanticPanes("count");
    await vi.waitFor(() => expect(tmuxRows(pane)).toContain("n1"));
    const owner = ownerFor("count", semantic!);
    const inOrder = (rows: string[]) => {
      const numbers = rows.filter((row) => /^n\d+$/u.test(row)).map((row) => Number(row.slice(1)));
      expect(numbers.length).toBeGreaterThan(0);
      numbers.forEach((value, index) => expect(value).toBe(numbers[0]! + index));
    };
    for (let round = 0; round < 30; round++) {
      const { viewer, rows } = await shown(owner);
      inOrder(rows);
      await delay(round % 3 === 0 ? 60 : 5);
      await viewer.close();
      // Two of three times the pane is paused before the return.
      if (round % 3 !== 1) for (const park of parkTimers.splice(0)) park();
      await delay(round % 2 === 0 ? 40 : 0);
    }
    const { viewer } = await shown(owner);
    writeFileSync(stop, "");
    await vi.waitFor(() => expect(tmuxRows(pane).at(-1)).toBe("last"));
    await delay(300);
    const second = await shown(owner);
    expect(second.rows.at(-1)).toBe("last");
    inOrder(second.rows);
    expect(second.rows).toEqual(tmuxRows(pane).slice(-second.rows.length));
    await second.viewer.close();
    await viewer.close();
    await layout.close();
  }, 60_000);
});
