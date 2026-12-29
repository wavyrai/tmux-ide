import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { TerminalReplicaSnapshot } from "@tmux-ide/contracts";
import { applyTerminalReplicaPatch } from "@tmux-ide/core";
import { MirrorControlChannel } from "../mirror/control-channel.ts";
import type { MirrorFlowRecoveryObservation } from "../mirror/session-channel.ts";
import { SessionRuntimeRegistry } from "./registry.ts";
import { DAEMON_HISTORY_ROW_CAP } from "./terminal-interpreter-backend.ts";

const available = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const socketName = `zz-runtime-opening-${process.pid}-${randomUUID().slice(0, 8)}`;
const directory = mkdtempSync(join(tmpdir(), "tmux-runtime-opening-"));
const configFile = join(directory, "tmux.conf");
writeFileSync(configFile, "set-option -g history-limit 30000\n");
const tmux = (...args: string[]) =>
  execFileSync("tmux", ["-L", socketName, "-f", configFile, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMUX: "" },
  }).trimEnd();
/**
 * The same without blocking. The daemon code runs in this process: a check that
 * blocks it on every poll keeps it from reading tmux's captures in time.
 */
const askTmux = async (...args: string[]) => {
  const { stdout } = await promisify(execFile)(
    "tmux",
    ["-L", socketName, "-f", configFile, ...args],
    { encoding: "utf8", env: { ...process.env, TMUX: "" }, maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout.trimEnd();
};
afterAll(() => {
  spawnSync("tmux", ["-L", socketName, "kill-server"], { stdio: "ignore" });
  rmSync(directory, { recursive: true, force: true });
});

function text(snapshot: TerminalReplicaSnapshot, includeHistory = false): string {
  return (includeHistory ? [...snapshot.history, ...snapshot.grid] : snapshot.grid)
    .map((row) =>
      row.cells
        .map((cell) => (cell.width === 0 ? "" : cell.grapheme || " "))
        .join("")
        .trimEnd(),
    )
    .join("\n")
    .trimEnd();
}

describe.skipIf(!available)("native concurrent runtime opening", () => {
  it.each(
    ["off", "top", "bottom"].flatMap((border) =>
      [0, 20000].map((historyLines) => ({ border, historyLines })),
    ),
  )(
    "shares native pane replicas across two clients with $border borders and $historyLines history lines",
    async ({ border, historyLines }) => {
      const session = `opening-${border}-${historyLines}`;
      const script = join(directory, `${session}.mjs`);
      writeFileSync(
        script,
        `process.stdin.setRawMode(true);process.stdin.on('data', data=>process.stdout.write(data));process.stdout.write(Array.from({length:${historyLines}},(_,i)=>process.argv[2]+'-'+i+'\\r\\n').join('')+process.argv[2]);setInterval(()=>{},10000);`,
      );
      tmux(
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "120",
        "-y",
        "40",
        `${process.execPath} ${script} ALPHA`,
      );
      tmux("set-option", "-t", session, "status", "off");
      tmux("split-window", "-h", "-t", session, `${process.execPath} ${script} BETA`);
      tmux("split-window", "-v", "-t", session, `${process.execPath} ${script} GAMMA`);
      tmux("set-option", "-w", "-t", session, "pane-border-status", border);
      const panes = tmux("list-panes", "-t", session, "-F", "#{pane_id}").split("\n");
      const labels = ["ALPHA", "BETA", "GAMMA"];
      panes.forEach((pane, index) =>
        tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", `pane.opening.${index}`),
      );
      await vi.waitFor(() =>
        panes.forEach((pane, index) =>
          expect(tmux("capture-pane", "-p", "-t", pane).split("\n").at(-1)).toBe(labels[index]),
        ),
      );
      let channels = 0;
      let captures = 0;
      const capturesByPane = new Map<string, number>();
      const recoveries: MirrorFlowRecoveryObservation[] = [];
      const registry = new SessionRuntimeRegistry({
        generation: randomUUID(),
        mirror: {
          onFlowRecoveryObserved: (_session, observation) => {
            recoveries.push(observation);
            if (recoveries.length > 64) recoveries.shift();
          },
          createIo: (target, handlers) => {
            channels++;
            const io = new MirrorControlChannel({
              session: target,
              handlers,
              socketName,
              configFile,
            });
            // Native bootstrap uses an atomic collector, not an ANSI command-list
            // reply. Count accepted snapshot attempts regardless of wire encoding.
            const arm = io.armAtomicPaneSnapshotCollector.bind(io);
            io.armAtomicPaneSnapshotCollector = (spec, timeoutMs) => {
              const accepted = arm(spec, timeoutMs);
              if (accepted && spec.kind !== "pause") {
                expect(panes).toContain(spec.runtimePaneId);
                captures++;
                capturesByPane.set(
                  spec.runtimePaneId,
                  (capturesByPane.get(spec.runtimePaneId) ?? 0) + 1,
                );
              }
              return accepted;
            };
            return io;
          },
          internalReadHookEmission: (pane, marker) => ({
            bufferName: "opening-observer",
            signalChannel: "opening-observer",
            record: `${pane}|${marker}|workspace.pane.read|`,
          }),
        },
      });
      const clients = [
        registry.connect(session, "opentui", "opening:tui"),
        registry.connect(session, "web", "opening:web"),
      ];
      const snapshots = clients.map(() => new Map<number, TerminalReplicaSnapshot>());
      const incarnations = clients.map(() => new Map<number, string>());
      try {
        // Start all six subscriptions in the same turn. Real control replies
        // must remain correctly associated despite different pane dimensions.
        const started = performance.now();
        const subscriptions = await Promise.all(
          clients.flatMap((client, clientIndex) =>
            panes.map((_pane, paneIndex) =>
              client.subscribeReplica(`pane.opening.${paneIndex}`, (update) => {
                const target = snapshots[clientIndex]!;
                if (update.type === "terminal.seed") target.set(paneIndex, update.snapshot);
                else if (update.type === "terminal.patch" && target.has(paneIndex))
                  target.set(
                    paneIndex,
                    applyTerminalReplicaPatch(target.get(paneIndex)!, update.patch),
                  );
                incarnations[clientIndex]!.set(paneIndex, update.incarnation);
              }),
            ),
          ),
        );
        const openingMs = performance.now() - started;
        // A recovery may retry a fenced snapshot. Shared canonical ownership
        // still converges once per pane, independently of its two subscribers.
        const converged = recoveries.filter((observation) => observation.phase === "converged");
        expect(converged.map((observation) => observation.semanticPaneId).sort()).toEqual(
          panes.map((_pane, index) => `pane.opening.${index}`).sort(),
        );
        for (const pane of panes) expect(capturesByPane.get(pane)).toBeGreaterThanOrEqual(1);
        const openingCaptures = captures;
        console.info(
          JSON.stringify({
            border,
            historyLines,
            openingMs: Math.round(openingMs),
            captures,
            channels,
          }),
        );
        let stage = "opening";
        const heldRows = new Map<number, number>();
        const verifyNative = async () => {
          // Check every pane's cheap convergence signals before walking any
          // full history. Repeatedly comparing already-ready 20k-line siblings
          // would block the control reader that the remaining pane needs.
          for (const [index, pane] of panes.entries()) {
            const facts = "#{pane_width} #{pane_height} #{history_size}";
            const [cols, rows, historySize] = (
              await askTmux("display-message", "-p", "-t", pane, facts)
            )
              .split(" ")
              .map(Number) as [number, number, number];
            if (historyLines > 0) expect(historySize).toBeGreaterThan(historyLines - 100);
            // #873: the daemon holds at most its cap of tmux's newest rows.
            const held = Math.min(historySize, DAEMON_HISTORY_ROW_CAP);
            heldRows.set(index, held);
            for (const snapshot of snapshots) {
              expect(snapshot.get(index)!.history, `${stage}: ${pane} history`).toHaveLength(held);
              expect(snapshot.get(index)).toMatchObject({ cols, rows });
            }
          }
          for (const [index, pane] of panes.entries()) {
            const nativeHistory = await askTmux(
              "capture-pane",
              "-p",
              "-S",
              `-${heldRows.get(index)!}`,
              "-t",
              pane,
            );
            const nativeVisible = await askTmux("capture-pane", "-p", "-t", pane);
            for (const snapshot of snapshots) {
              expect(text(snapshot.get(index)!)).toBe(nativeVisible);
              expect(text(snapshot.get(index)!, true)).toBe(nativeHistory);
            }
            expect(incarnations[0]!.get(index)).toBe(incarnations[1]!.get(index));
          }
        };
        // The tmux we ship sends the newest rows first and the older ones after (#873).
        await vi.waitFor(verifyNative, { timeout: 10_000 });
        const priorIncarnations = new Map(incarnations[0]);
        await clients[1]!.close();
        clients[1] = registry.connect(session, "web", "opening:web:reconnected");
        snapshots[1]!.clear();
        incarnations[1]!.clear();
        const reconnecting = panes.map((_pane, paneIndex) =>
          clients[1]!.subscribeReplica(`pane.opening.${paneIndex}`, (update) => {
            if (update.type === "terminal.seed") snapshots[1]!.set(paneIndex, update.snapshot);
            else if (update.type === "terminal.patch" && snapshots[1]!.has(paneIndex))
              snapshots[1]!.set(
                paneIndex,
                applyTerminalReplicaPatch(snapshots[1]!.get(paneIndex)!, update.patch),
              );
            incarnations[1]!.set(paneIndex, update.incarnation);
          }),
        );
        const pendingReconnect = Promise.all(reconnecting);
        void pendingReconnect.catch(() => undefined);
        tmux("send-keys", "-t", panes[0]!, "-l", "--", "-LIVE");
        const reconnected = await pendingReconnect;
        await vi.waitFor(
          async () => {
            expect(text(snapshots[0]!.get(0)!)).toContain("ALPHA-LIVE");
            await verifyNative();
          },
          { timeout: 3000 },
        );
        expect(incarnations[1]).toEqual(priorIncarnations);
        // Reconnecting the second viewer reuses every already-open owner:
        // it must not trigger even one additional snapshot attempt.
        expect(captures).toBe(openingCaptures);
        expect(recoveries.filter((observation) => observation.phase === "converged")).toEqual(
          converged,
        );
        stage = "resize";
        const resizeStarted = performance.now();
        tmux("resize-window", "-t", session, "-x", "93", "-y", "31");
        // This is a functional convergence test, not a reference-host latency
        // budget. Shared Linux runners need about seven seconds even for the
        // initial 20k-line capture above; allow the full reseed to finish while
        // preserving exact native history, geometry and both-client assertions.
        await vi.waitFor(verifyNative, { timeout: 10000 });
        console.info(
          JSON.stringify({
            border,
            historyLines,
            resizeMs: Math.round(performance.now() - resizeStarted),
          }),
        );
        expect(channels).toBe(1);
        expect(registry.qualificationSnapshot().controlChannels).toBe(1);
        expect(Object.keys(registry.qualificationSnapshot().sessions[0]!.replicas)).toHaveLength(3);
        await Promise.all(
          [...subscriptions, ...reconnected].map((subscription) => subscription.close()),
        );
      } catch (error) {
        console.error(JSON.stringify({ border, historyLines, captures, recoveries }));
        throw error;
      } finally {
        await Promise.all(clients.map((client) => client.close()));
        await registry.dispose();
      }
    },
    30000,
  );
});

describe.skipIf(!available)("native pane replacement during opening", () => {
  it("rejects both pending clients and fences late capture replies from a replacement pane", async () => {
    const session = "opening-replacement";
    const script = join(directory, "replacement.mjs");
    writeFileSync(
      script,
      "process.stdin.setRawMode(true);process.stdin.on('data',data=>process.stdout.write(data));process.stdout.write(process.argv[2]);setInterval(()=>{},10000);",
    );
    tmux(
      "new-session",
      "-d",
      "-s",
      session,
      "-x",
      "120",
      "-y",
      "40",
      `${process.execPath} ${script} SIBLING`,
    );
    const siblingPane = tmux("display-message", "-p", "-t", session, "#{pane_id}");
    const oldPane = tmux(
      "split-window",
      "-h",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      session,
      `${process.execPath} ${script} OLD`,
    );
    tmux("set-option", "-p", "-t", siblingPane, "@tmux_ide_pane_id", "pane.race.sibling");
    tmux("set-option", "-p", "-t", oldPane, "@tmux_ide_pane_id", "pane.race.replaced");
    await vi.waitFor(() => expect(tmux("capture-pane", "-p", "-t", oldPane)).toBe("OLD"));
    const oldPid = Number(tmux("display-message", "-p", "-t", oldPane, "#{pane_pid}"));
    const lateReplies: Array<() => void> = [];
    const heldNonces: string[] = [];
    let channels = 0;
    const registry = new SessionRuntimeRegistry({
      generation: randomUUID(),
      mirror: {
        createIo: (target, handlers) => {
          channels++;
          const io = new MirrorControlChannel({
            session: target,
            handlers,
            socketName,
            configFile,
          });
          const arm = io.armAtomicPaneSnapshotCollector.bind(io);
          io.armAtomicPaneSnapshotCollector = (spec, timeout) =>
            arm(
              {
                ...spec,
                onSettled: (result) => {
                  if (spec.kind !== "pause" && spec.runtimePaneId === oldPane && result.ok) {
                    // Delay only application delivery of a genuinely completed snapshot.
                    // Real framing/drain completes normally; this is not raw-wire reordering.
                    heldNonces.push(spec.nonce);
                    lateReplies.push(() => spec.onSettled(result));
                  } else spec.onSettled(result);
                },
              },
              timeout,
            );
          return io;
        },
      },
    });
    const clients = [
      registry.connect(session, "opentui", "race:tui"),
      registry.connect(session, "web", "race:web"),
    ];
    let sibling: TerminalReplicaSnapshot | undefined;
    let siblingIncarnation: string | undefined;
    try {
      await clients[0]!.subscribeReplica("pane.race.sibling", (update) => {
        if (update.type === "terminal.seed") sibling = update.snapshot;
        else if (update.type === "terminal.patch" && sibling)
          sibling = applyTerminalReplicaPatch(sibling, update.patch);
        siblingIncarnation = update.incarnation;
      });
      const originalSiblingIncarnation = siblingIncarnation;
      let failures: PromiseSettledResult<unknown>[] | undefined;
      void Promise.allSettled(
        clients.map((client) => client.subscribeReplica("pane.race.replaced", () => undefined)),
      ).then((results) => {
        failures = results;
      });
      await vi.waitFor(() => expect(lateReplies.length).toBeGreaterThan(0));
      tmux("kill-pane", "-t", oldPane);
      await vi.waitFor(() => {
        expect(tmux("list-panes", "-t", session, "-F", "#{pane_id}").split("\n")).not.toContain(
          oldPane,
        );
        let code: string | undefined;
        try {
          process.kill(oldPid, 0);
        } catch (error) {
          code = (error as NodeJS.ErrnoException).code;
        }
        expect(code).toBe("ESRCH");
      });
      await vi.waitFor(
        () => expect(failures?.map((result) => result.status)).toEqual(["rejected", "rejected"]),
        { timeout: 3000 },
      );
      const replacement = tmux(
        "split-window",
        "-h",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        session,
        `${process.execPath} ${script} NEW`,
      );
      expect(replacement).not.toBe(oldPane);
      const replacementPid = Number(
        tmux("display-message", "-p", "-t", replacement, "#{pane_pid}"),
      );
      expect(replacementPid).not.toBe(oldPid);
      tmux("set-option", "-p", "-t", replacement, "@tmux_ide_pane_id", "pane.race.replaced");
      await vi.waitFor(async () => {
        expect(tmux("capture-pane", "-p", "-t", replacement)).toBe("NEW");
        expect(
          (await clients[0]!.describe()).panes.some(
            (pane) => pane.semanticPaneId === "pane.race.replaced",
          ),
        ).toBe(true);
      });
      const snapshots: Array<TerminalReplicaSnapshot | undefined> = [];
      const replacementPublications: string[] = [];
      await Promise.all(
        clients.map((client, index) =>
          client.subscribeReplica("pane.race.replaced", (update) => {
            if (update.type === "terminal.seed") snapshots[index] = update.snapshot;
            else if (update.type === "terminal.patch" && snapshots[index])
              snapshots[index] = applyTerminalReplicaPatch(snapshots[index]!, update.patch);
            if (snapshots[index]) replacementPublications.push(text(snapshots[index]!));
          }),
        ),
      );
      for (const release of lateReplies) release();
      tmux("send-keys", "-t", replacement, "-l", "--", "-LIVE");
      tmux("send-keys", "-t", siblingPane, "-l", "--", "-LIVE");
      await vi.waitFor(() => {
        expect(snapshots.map((snapshot) => text(snapshot!))).toEqual(["NEW-LIVE", "NEW-LIVE"]);
        expect(text(sibling!)).toBe("SIBLING-LIVE");
      });
      expect(replacementPublications.length).toBeGreaterThanOrEqual(4);
      expect(
        replacementPublications.every(
          (value) => value.startsWith("NEW") && "NEW-LIVE".startsWith(value),
        ),
      ).toBe(true);
      expect(siblingIncarnation).toBe(originalSiblingIncarnation);
      expect(channels).toBe(1);
      process.stdout.write(
        "TM06 opening replacement: " +
          JSON.stringify({
            mechanism:
              "delayed application result after real collector completion; framing/drain unchanged",
            oldPane,
            oldPid,
            oldProcessAbsent: true,
            replacement,
            replacementPid,
            heldNonces,
            releasedResults: lateReplies.length,
            pendingResults: failures?.map((result) => result.status),
            replacementPublications,
            siblingIncarnation,
            originalSiblingIncarnation,
            channels,
          }) +
          "\n",
      );
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await registry.dispose();
    }
  }, 10000);
});
