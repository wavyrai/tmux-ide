import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
  TerminalDeliveryEnvelope,
  TerminalDeliveryOffer,
  TerminalDeliveryServerMessage,
} from "@tmux-ide/contracts";
import {
  admitTerminalDeliveryChunk,
  admitTerminalDeliveryEnvelope,
  commitTerminalDelivery,
  completeTerminalDelivery,
  createTerminalDeliveryClientState,
  TerminalDeliveryAssembler,
  type TerminalDeliveryClientState,
} from "@tmux-ide/core";
import { MirrorService } from "../mirror/mirror-service.ts";
import { MirrorControlChannel } from "../mirror/control-channel.ts";
import { PARK_AFTER_MS, SessionRuntimeTerminalReplicaOwner } from "./terminal-replica-owner.ts";
import {
  SessionRuntimeTerminalDeliveryHub,
  type TerminalDeliveryConnection,
  type TerminalDeliveryOpenOptions,
} from "./terminal-delivery-hub.ts";
import { SYSTEM_SESSION_RUNTIME_SCHEDULER } from "./runtime-scheduler.ts";

const binary = process.env.TMUX_IDE_BOUNDARY_TEST_BINARY;
// The app's offer: binary semantic delivery, partial history, pipelining, many-pane.
const OFFER: TerminalDeliveryOffer = {
  protocolVersions: [1, 109, 122, 124, 126],
  encodings: ["semantic-compact-v1"],
  richPlacements: false,
};

interface Viewer {
  readonly connection: TerminalDeliveryConnection;
  readonly messages: TerminalDeliveryServerMessage[];
  readonly commits: TerminalDeliveryEnvelope[];
  state: TerminalDeliveryClientState;
  consumed: number;
}

/**
 * #978 against a real tmux pane, through the real replica owner and hub: a 126
 * pane hidden and shown again on the same socket, and a client that closes and
 * reopens with its resume cursor. Neither gets a seed.
 *
 * With 300 history rows the client lacks some (the 200-row tail). A pane whose
 * owner parked while hidden is then seeded on its return (#978 report), so the
 * park runs only in the 50-row case, where the client holds every row.
 */
it.skipIf(!binary).each([
  { lines: 50, park: true },
  { lines: 300, park: false },
])(
  "a pane shown again and a resumed delivery get patches from the held base: %o",
  async ({ lines, park }) => {
    const root = mkdtempSync(join(tmpdir(), "tmux-resume-"));
    const socket = `zz-resume-${process.pid}-${randomUUID().slice(0, 8)}`;
    const env = { ...process.env, HOME: root, TMUX: "", TERM: "xterm-256color" };
    const native = (...args: string[]) =>
      execFileSync(binary!, ["-L", socket, "-f", "/dev/null", ...args], {
        env,
        encoding: "utf8",
        timeout: 5000,
      }).trimEnd();
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const generation = randomUUID();
    const parkTimers: (() => void)[] = [];
    let mirror: MirrorService | undefined;
    let owner: SessionRuntimeTerminalReplicaOwner | undefined;
    let hub: SessionRuntimeTerminalDeliveryHub | undefined;
    const viewers: Viewer[] = [];
    const drain = (viewer: Viewer) => {
      while (viewer.consumed < viewer.messages.length) {
        const envelope = viewer.messages[viewer.consumed]!;
        if (envelope.type !== "terminal.delivery") throw new Error(`unexpected ${envelope.type}`);
        if (viewer.messages.length - viewer.consumed < envelope.chunkCount + 1) return;
        let admitted = admitTerminalDeliveryEnvelope(viewer.state, envelope);
        const assembler = new TerminalDeliveryAssembler(envelope);
        for (let i = 1; i <= envelope.chunkCount; i++) {
          const chunk = viewer.messages[viewer.consumed + i]!;
          if (chunk.type !== "terminal.delivery.chunk") throw new Error("unexpected nonchunk");
          admitted = admitTerminalDeliveryChunk(admitted, chunk);
          assembler.write(chunk);
        }
        const committed = commitTerminalDelivery(
          admitted,
          completeTerminalDelivery(admitted, assembler),
        );
        viewer.state = committed.state;
        viewer.consumed += envelope.chunkCount + 1;
        viewer.commits.push(envelope);
        viewer.connection.ack(committed.ack);
      }
    };
    const open = async (
      pane: string,
      options: TerminalDeliveryOpenOptions,
      held?: TerminalDeliveryClientState,
    ): Promise<Viewer> => {
      const messages: TerminalDeliveryServerMessage[] = [];
      const connection = await hub!.open(
        `viewer-${viewers.length}`,
        pane,
        OFFER,
        (message) => {
          messages.push(message);
        },
        undefined,
        undefined,
        options,
      );
      if (!connection.negotiation.accepted) throw new Error("semantic negotiation failed");
      const negotiated = connection.negotiation.negotiated;
      const viewer: Viewer = {
        connection,
        messages,
        commits: [],
        // A resumed client keeps its store and takes the new stream's nonce.
        state: held
          ? { ...held, negotiated }
          : createTerminalDeliveryClientState(negotiated, "resume", pane),
        consumed: 0,
      };
      viewers.push(viewer);
      return viewer;
    };
    const bottom = (state: TerminalDeliveryClientState) =>
      state.canonicalSnapshot?.grid
        .map((row) =>
          row.cells
            .map((cell) => cell.grapheme || " ")
            .join("")
            .trimEnd(),
        )
        .filter((line) => line.length > 0)
        .at(-1);
    const latestHash = () => hub!.convergenceSnapshot().panes[0]?.stateHash;
    const frames = (viewer: Viewer) =>
      viewer.commits.map((envelope) => [envelope.frame, envelope.baseRevision]);
    try {
      const script = join(root, "producer.cjs");
      writeFileSync(
        script,
        `for(let i=0;i<${lines};i++)process.stdout.write('line-'+i+'\\r\\n');let n=0;process.stdin.setRawMode(true);process.stdin.on('data',b=>{for(const c of b){n++;process.stdout.write('STEP-'+n+'\\r\\n');}});`,
      );
      const pane = native(
        "new-session",
        "-d",
        "-s",
        "resume",
        "-x",
        "60",
        "-y",
        "10",
        "-P",
        "-F",
        "#{pane_id}",
        `${quote(process.execPath)} ${quote(script)}`,
      );
      native("set-option", "-t", "resume", "status", "off");
      await vi.waitFor(() =>
        expect(native("capture-pane", "-p", "-t", pane)).toContain(`line-${lines - 1}`),
      );
      mirror = new MirrorService({
        executable: binary!,
        socketName: socket,
        configFile: "/dev/null",
        createIo: (session, handlers) =>
          new MirrorControlChannel({
            executable: binary!,
            socketName: socket,
            configFile: "/dev/null",
            session,
            handlers,
          }),
      });
      const semanticPane = (await mirror.describeSession("resume")).panes[0]!.semanticPaneId;
      owner = new SessionRuntimeTerminalReplicaOwner(generation, "resume", semanticPane, mirror, {
        incarnation: "resume:0",
        initialRevision: 0,
        // The park grace period elapses when the test says so.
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
      hub = new SessionRuntimeTerminalDeliveryHub(generation, "resume", () => owner!);
      const send = (viewer: Viewer, step: number) => {
        native("send-keys", "-t", pane, "-l", "x");
        return vi.waitFor(() => {
          drain(viewer);
          expect(bottom(viewer.state)).toBe(`STEP-${step}`);
          expect(viewer.state.appliedHash).toBe(latestHash());
          expect(hub!.metrics().inFlight).toBe(0);
        });
      };

      // Same socket: seed, hide until the owner parks, then show again.
      const first = await open(semanticPane, { manyPane: true });
      await vi.waitFor(() => {
        drain(first);
        expect(bottom(first.state)).toBe(`line-${lines - 1}`);
        expect(hub!.metrics().inFlight).toBe(0);
      });
      expect((first.state.historyUnloaded?.rows ?? 0) > 0).toBe(lines > 200);
      await send(first, 1);
      const seeded = first.commits.length;
      first.connection.setVisibility("hidden");
      await vi.waitFor(() => expect(parkTimers.length).toBeGreaterThan(0));
      if (park) for (const fire of parkTimers.splice(0)) fire();
      expect(owner.parked).toBe(park);
      // Output while hidden (and parked: tmux runs the pane, the channel is frozen).
      native("send-keys", "-t", pane, "-l", "x");
      await vi.waitFor(() => expect(native("capture-pane", "-p", "-t", pane)).toContain("STEP-2"));
      first.connection.setVisibility("visible");
      await vi.waitFor(
        () => {
          drain(first);
          expect(bottom(first.state)).toBe("STEP-2");
          expect(first.state.appliedHash).toBe(latestHash());
          expect(hub!.metrics().inFlight).toBe(0);
        },
        { timeout: 5000 },
      );
      expect(
        frames(first)
          .slice(seeded)
          .map(([frame]) => frame),
      ).not.toContain("seed");
      expect(first.state.failed).toBe(false);

      // A new socket: the client closes, then reopens with its cursor.
      await send(first, 3);
      const held = first.state;
      await first.connection.close();
      expect(hub.metrics().resumeBases).toBe(1);
      native("send-keys", "-t", pane, "-l", "x");
      await vi.waitFor(() => expect(native("capture-pane", "-p", "-t", pane)).toContain("STEP-4"));
      const second = await open(
        semanticPane,
        {
          manyPane: true,
          resume: {
            deliveryNonce: held.negotiated.deliveryNonce,
            incarnation: held.incarnation!,
            revision: held.appliedRevision,
            hash: held.appliedHash!,
          },
        },
        held,
      );
      expect(second.connection.resumed).toEqual({
        revision: held.appliedRevision,
        hash: held.appliedHash,
      });
      await vi.waitFor(() => {
        drain(second);
        expect(bottom(second.state)).toBe("STEP-4");
        expect(second.state.appliedHash).toBe(latestHash());
        expect(hub!.metrics().inFlight).toBe(0);
      });
      await send(second, 5);
      expect(frames(second).map(([frame]) => frame)).not.toContain("seed");
      expect(frames(second)[0]).toEqual(["patch", held.appliedRevision]);
      expect(second.state.failed).toBe(false);
    } finally {
      for (const viewer of viewers) await viewer.connection.close().catch(() => undefined);
      await owner?.dispose().catch(() => undefined);
      await mirror?.dispose().catch(() => undefined);
      spawnSync(binary!, ["-L", socket, "kill-server"], { env, timeout: 5000, stdio: "ignore" });
    }
  },
  30_000,
);
