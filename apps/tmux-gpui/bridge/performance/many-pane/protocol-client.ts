/**
 * A Node client that opens a session's pane stream the way the native Mac app
 * does (card #974), and counts what it costs: requests, frames and bytes at the
 * fetch and socket boundary, and seeds, reseeds and patches per pane.
 *
 * C below is apps/tmux-gpui/upstream/crates/herdr-client/src.
 *
 * What it does, as the app does it:
 * - open(): `POST api/v2/capabilities?nativeSurfaces=1` with `{}`
 *   (C/tmux_daemon/native_surface_capability.rs), then the one-request attach
 *   `POST api/v1/tmux-servers/{serverId}/{generation}/sessions/{liveSessionId}/attach`
 *   (C/tmux_daemon/attach.rs) with the app's headers (capability.rs
 *   `issue_headers`) and a `gpui:<uuid>` host client id. The answer's issued
 *   descriptor goes to `connectIssuedPaneStreamRuntimeClient`.
 * - The redeem frame travels in the `x-tmux-ide-redeem` upgrade header
 *   (C/tmux_stream/worker.rs); when the 101 says `accepted`, the frame the
 *   library would send after open is not sent.
 * - Every delivery is decoded with packages/core terminal-delivery and ACKed.
 * - After a pane's first commit, panes outside the window of the selected pane
 *   are told `hidden`, only on change, per delivery nonce
 *   (C/tmux_controller_visibility.rs `follow_visibility`).
 * - Presence foreground and an input authority request after ready
 *   (C/tmux_control/mod.rs); the library sends both.
 * - Input is `{"type":"input",...,"kind":"text","expectedLifetime"}`.
 * - A ping of its own every 10 s, and one after a send on a link quiet for 1 s
 *   (C/tmux_stream/pinger.rs).
 * - close(): the app retires the controller and shuts the TCP socket down with
 *   no close frame (C/tmux_controller.rs `retire`, worker.rs `cancel`). This
 *   client terminates the socket the same way, for every close it starts.
 * - home() and back() (#978): Home parks a 126 stream on the same socket and
 *   tells every seeded pane `hidden`; Back promotes the selected window again
 *   (the app's `Controller::park` and `Resume`, card #978).
 * - drop() and reconnect() (#978): the socket ends with no close frame; the
 *   next issue reuses the last capabilities answer and host client id, and
 *   with `resume` carries `stream.manyPane.resume` built from each pane's
 *   last committed (and so acknowledged) base. A ready frame whose `resumed`
 *   names that base keeps it; any other pane waits for a seed.
 *
 * DIFFERENCES from the app:
 * 1. Capability 116 (native surfaces) is never offered: the client cannot
 *    render surfaces. The rest of the offer is the app's for that daemon
 *    version, computed as if 116 were in it (so 120 stays where the app has
 *    120).
 * 2. Capability 110 (binary delivery, local) is added to the offer. The app
 *    gets `semantic-binary-v1` from 114 alone; the daemon-client library only
 *    accepts a binary negotiation when 109 or 110 is in the offer. 114 already
 *    implies 110 on the daemon side, so the daemon's choices do not change.
 * 3. Graphics (101, 114, 103, 104) are offered as the app offers them, but the
 *    client never asks for image bytes and never sends `terminal-cell-pixels`
 *    (the app sends it once its window has a cell size). A
 *    `terminal-graphics-local` or projection frame would fail the library's
 *    stream; shells without images send none.
 * 4. No viewport fit and no geometry authority: the app fits tmux to its window,
 *    which can resize panes and cause reseeds. Here tmux keeps its size.
 * 5. Before the library's ready promise resolves (after the input authority
 *    grant), ACKs and visibility frames go out through the same socket with
 *    the same frame schema the library uses, since the library hands out its
 *    client only then.
 * 6. A delivery the client cannot decode is recorded as a fault; the client
 *    sends no NACK. Older history (capability 122) is never asked for.
 * 7. Only the open path is modelled: the capability and attach requests. The
 *    app's other traffic (catalog, sessions, inventory refreshes, events) is
 *    not.
 * 8. Counted bytes are payload bytes: HTTP bodies (no headers) and WebSocket
 *    message or control payloads (no framing, no upgrade request). The redeem
 *    carried in the upgrade header is not counted.
 * 9. The app reads `daemon.json` and checks its fingerprint around requests;
 *    this client takes the address it is given.
 * 10. Parking does not release input presence, and the cached capabilities
 *    answer lives as long as this client object, not per daemon instance.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { constants as zlibConstants, inflateRawSync } from "node:zlib";
import WebSocket from "ws";
import {
  PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
  PANE_STREAM_MAX_PANES,
  PANE_STREAM_PROTOCOL_VERSION,
  PaneStreamClientFrameSchemaZ,
  PaneStreamIssueResultSchemaZ,
  PaneStreamRedeemFrameSchemaZ,
  PaneStreamTerminalDeliveryReadyFrameSchemaZ,
  type PaneStreamIssueDescriptor,
  type PaneStreamResumeCursor,
  type PaneStreamServerFrame,
  type TerminalDeliveryAck,
  type TerminalDeliveryNegotiationResult,
  type TerminalDeliveryOffer,
  type TerminalDeliveryServerMessage,
  type TerminalDeliveryVisibility,
} from "../../../../../packages/contracts/src/index.ts";
import {
  admitTerminalDeliveryChunk,
  admitTerminalDeliveryEnvelope,
  commitTerminalDelivery,
  completeTerminalDelivery,
  createTerminalDeliveryClientState,
  TerminalDeliveryAssembler,
  type TerminalDeliveryClientState,
} from "../../../../../packages/core/src/terminal-delivery.ts";
import {
  connectIssuedPaneStreamRuntimeClient,
  type PaneStreamClientSocket,
  type PaneStreamRuntimeClient,
} from "../../../../../packages/daemon-client/src/pane-stream-client.ts";
import { paneStreamSocketUrl } from "../../config.ts";
import type {
  ClientCounters,
  PaneFaultRecord,
  EchoSample,
  ManyPaneClient,
  ManyPaneClientOptions,
  OpenResult,
  PaneCounters,
  ReconnectResult,
  SessionAddress,
  StreamClose,
  WireCounters,
} from "./contract.ts";

const ORIGIN = "tmux-ide://app";
const REDEEM_HEADER = "x-tmux-ide-redeem";
/** #991: asked for on the SSH route only, as the app does; the daemon answers with the same. */
const COMPRESSION_HEADER = "x-tmux-ide-compression";
const DEFLATE_V1 = "deflate-v1";
/** The app's window rule input (attach.rs callers). */
const MAX_PANES = 24;
const PING_EVERY_MS = 10_000;
const QUIET_MS = 1_000;
const NATIVE_SURFACES = 116;
const BINARY_LOCAL = 110;

type Version = readonly [number, number, number];

function releaseAtLeast(version: string | null, since: Version): boolean {
  if (version === null) return false;
  const parts = version.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^\d{1,9}$/u.test(part))) return false;
  const [major, minor, patch] = parts.map(Number) as [number, number, number];
  if (major !== since[0]) return major > since[0];
  if (minor !== since[1]) return minor > since[1];
  return patch >= since[2];
}

/**
 * The app's `issue_versions` (capability.rs) for a header stream with
 * graphics, local images and interactive input, against a daemon of
 * `daemonVersion`, with or without native surfaces.
 */
export function appOfferedVersions(
  daemonVersion: string | null,
  nativeSurfaces: boolean,
): number[] {
  const versions = [1, 101, 114, 118, 103, 104];
  if (nativeSurfaces) versions.push(NATIVE_SURFACES);
  versions.push(105, 106);
  if (versions.length < 9) versions.push(119);
  else if (releaseAtLeast(daemonVersion, [2, 9, 25]))
    versions.splice(versions.indexOf(118), 1, 120);
  if (releaseAtLeast(daemonVersion, [2, 9, 26]) && versions.length < 16) versions.push(123);
  if (releaseAtLeast(daemonVersion, [2, 9, 27]) && versions.length < 16) versions.push(122);
  if (releaseAtLeast(daemonVersion, [2, 9, 27]) && versions.length < 16) versions.push(124);
  if (releaseAtLeast(daemonVersion, [2, 9, 30]) && versions.length < 16) versions.push(125);
  return versions;
}

/** What this client offers: the app's offer without 116, with 110 (DIFFERENCES 1, 2). */
export function clientOfferedVersions(
  daemonVersion: string | null,
  nativeSurfaces: boolean,
): number[] {
  const versions = appOfferedVersions(daemonVersion, nativeSurfaces).filter(
    (version) => version !== NATIVE_SURFACES,
  );
  if (!versions.includes(BINARY_LOCAL)) versions.push(BINARY_LOCAL);
  return versions;
}

/**
 * #978: the resume cursor of each pane whose last committed delivery the
 * client holds. The client ACKs every commit at once, so the committed base
 * is the acknowledged one. A pane with no base, or one that failed, needs a
 * reseed and sends no cursor.
 */
export function resumeCursors(
  held: Iterable<readonly [string, TerminalDeliveryClientState]>,
): PaneStreamResumeCursor[] {
  const cursors: PaneStreamResumeCursor[] = [];
  for (const [pane, state] of held) {
    if (
      state.failed ||
      state.tombstoned ||
      state.reseedRequired ||
      state.incarnation === null ||
      state.appliedRevision < 0 ||
      state.appliedHash === null ||
      !state.canonicalSnapshot
    )
      continue;
    cursors.push({
      pane,
      deliveryNonce: state.negotiated.deliveryNonce,
      incarnation: state.incarnation,
      revision: state.appliedRevision,
      hash: state.appliedHash,
    });
  }
  return cursors.slice(0, PANE_STREAM_MAX_PANES);
}

/**
 * #978: a pane's decoder on the new stream. When the ready frame says the
 * daemon resumed from exactly the base the client holds, on the same
 * generation and encoding, the held base carries over and the next delivery
 * is a patch on it. Anything else starts fresh and waits for a seed.
 */
export function resumedState(
  fresh: TerminalDeliveryClientState,
  held: TerminalDeliveryClientState | undefined,
  resumed: { readonly revision: number; readonly hash: string } | null | undefined,
): TerminalDeliveryClientState {
  if (
    !resumed ||
    !held ||
    held.failed ||
    held.incarnation === null ||
    !held.canonicalSnapshot ||
    held.appliedRevision !== resumed.revision ||
    held.appliedHash !== resumed.hash ||
    held.negotiated.generation !== fresh.negotiated.generation ||
    held.negotiated.encoding !== fresh.negotiated.encoding ||
    held.negotiated.partialHistory !== fresh.negotiated.partialHistory
  )
    return fresh;
  return Object.freeze({
    ...fresh,
    incarnation: held.incarnation,
    appliedRevision: held.appliedRevision,
    appliedHash: held.appliedHash,
    canonicalSnapshot: held.canonicalSnapshot,
    historyUnloaded: held.historyUnloaded,
  });
}

type MutableWire = { -readonly [K in keyof WireCounters]: WireCounters[K] };
type MutablePane = { -readonly [K in keyof PaneCounters]: PaneCounters[K] };

function emptyWire(): MutableWire {
  return {
    httpRequests: 0,
    httpBytesOut: 0,
    httpBytesIn: 0,
    wsUpgrades: 0,
    wsFramesIn: 0,
    wsTextFramesIn: 0,
    wsBinaryFramesIn: 0,
    wsBytesIn: 0,
    wsFramesOut: 0,
    wsBytesOut: 0,
  };
}

function wireDelta(after: WireCounters, before: WireCounters): WireCounters {
  const delta = emptyWire();
  for (const key of Object.keys(delta) as (keyof WireCounters)[])
    delta[key] = after[key] - before[key];
  return delta;
}

function rawLength(data: WebSocket.RawData): number {
  if (Array.isArray(data)) return data.reduce((sum, part) => sum + part.byteLength, 0);
  return data.byteLength;
}

function rawBytes(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}

/** #991: the upgrade header that asks for compression, on the SSH route only. */
export function compressionAsk(
  address: Pick<SessionAddress, "remoteSocketOrigin">,
): Readonly<Record<string, string>> {
  return address.remoteSocketOrigin === undefined ? {} : { [COMPRESSION_HEADER]: DEFLATE_V1 };
}

/**
 * #991: the app's inflater for a compressed stream. Each frame is `[kind][body]`;
 * the body continues one raw deflate stream, so it inflates with the plaintext
 * before it (the last 32 KiB, deflate's window) as its dictionary. Kind 0x82
 * is a binary message stored as is, outside that stream.
 */
export function paneStreamInflater(): (frame: Uint8Array) => { binary: boolean; payload: Buffer } {
  let history = Buffer.alloc(0);
  const tail = Buffer.from([0, 0, 0xff, 0xff]);
  return (frame) => {
    const kind = frame[0];
    const body = Buffer.from(frame.buffer, frame.byteOffset + 1, frame.byteLength - 1);
    if (kind === 0x82) return { binary: true, payload: Buffer.from(body) };
    if (kind !== 0x01 && kind !== 0x02) throw new Error(`compressed frame of unknown kind ${kind}`);
    const payload = inflateRawSync(Buffer.concat([body, tail]), {
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
      ...(history.byteLength > 0 ? { dictionary: history } : {}),
    });
    const next = Buffer.concat([history, payload]);
    history = next.byteLength > 32 * 1024 ? Buffer.from(next.subarray(-32 * 1024)) : next;
    return { binary: kind === 0x02, payload };
  };
}

const PANE_IN_TEXT = /^\{"type":"terminal-[a-z-]+","pane":"([^"]+)"/u;
const PANE_IN_HEADER = /"pane":"([^"]+)"/u;

/** The pane a frame is for, read from its start without a full decode. */
function framePane(data: WebSocket.RawData, isBinary: boolean): string | null {
  const bytes = rawBytes(data);
  if (!isBinary) {
    const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 256));
    return PANE_IN_TEXT.exec(head.toString("latin1"))?.[1] ?? null;
  }
  if (bytes.byteLength < 8) return null;
  const isDelivery = bytes[0] === 84 && bytes[1] === 68 && bytes[2] === 67 && bytes[3] === 49;
  const headerLength = isDelivery
    ? Math.min(((bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!) >>> 0, 4096)
    : 512;
  const head = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + 8,
    Math.min(bytes.byteLength - 8, headerLength),
  );
  return PANE_IN_HEADER.exec(head.toString("latin1"))?.[1] ?? null;
}

type ReadyListener = (
  pane: string,
  resumed: { readonly revision: number; readonly hash: string } | null,
) => void;

const READY_HEAD = '{"type":"terminal-delivery-ready"';

/** A terminal-delivery-ready text frame's pane and `resumed` (#978). */
function readyFrame(data: WebSocket.RawData, onReady: ReadyListener): void {
  const bytes = rawBytes(data);
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!text.subarray(0, READY_HEAD.length).equals(Buffer.from(READY_HEAD, "latin1"))) return;
  const frame = PaneStreamTerminalDeliveryReadyFrameSchemaZ.safeParse(
    JSON.parse(text.toString("utf8")),
  );
  if (frame.success) onReady(frame.data.pane, frame.data.resumed ?? null);
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

interface PaneDecode {
  state: TerminalDeliveryClientState;
  assembler: TerminalDeliveryAssembler | null;
  /** Seeded under the current delivery nonce. */
  seeded: boolean;
}

interface EchoWaiter {
  readonly pane: string;
  readonly marker: string;
  readonly sentAtMs: number;
  readonly settle: (sample: EchoSample) => void;
}

interface Stream {
  readonly ws: WebSocket;
  readonly closed: Promise<void>;
  runtime: PaneStreamRuntimeClient | null;
  readonly workspaceName: string;
  panes: Set<string>;
  readonly decoders: Map<string, PaneDecode>;
  readonly layouts: Map<string, ReadonlySet<string>>;
  readonly told: Map<string, { readonly nonce: string; readonly visible: boolean }>;
  readonly waiters: Set<EchoWaiter>;
  ended: boolean;
  onProgress: (() => void) | null;
  /** #978: the previous stream's states, each used once, by its pane's first negotiation. */
  readonly held: Map<string, TerminalDeliveryClientState>;
  /** #978: each ready frame's `resumed`, read from the socket before the library dispatches it. */
  readonly readyResumed: Map<string, { readonly revision: number; readonly hash: string } | null>;
  readonly resumed: Set<string>;
  readonly resumeMismatches: Set<string>;
}

export interface VisibilityRecord {
  readonly atMs: number;
  readonly pane: string;
  readonly visibility: TerminalDeliveryVisibility;
}

/** Facts beyond the contract, for the live check. */
export interface ManyPaneClientDiagnostics {
  readonly offeredVersions: readonly number[] | null;
  readonly negotiatedEncodings: Readonly<Record<string, string>>;
  readonly redeemInUpgrade: boolean | null;
  readonly visibility: readonly VisibilityRecord[];
  readonly faults: readonly string[];
  readonly selection: { readonly panes: readonly string[]; readonly window: string | null } | null;
  /** Every WebSocket URL this client connected to, in order (the SSH route proves its host here). */
  readonly socketUrls: readonly string[];
}

export function createManyPaneClient(
  options: ManyPaneClientOptions,
): ManyPaneClient & { readonly diagnostics: () => ManyPaneClientDiagnostics } {
  const { address } = options;
  const wire = emptyWire();
  const paneCounters = new Map<string, MutablePane>();
  const closes: StreamClose[] = [];
  const seenNonces = new Set<string>();
  const negotiatedEncodings = new Map<string, string>();
  const visibilityLog: VisibilityRecord[] = [];
  const faults: string[] = [];
  const paneFaults: PaneFaultRecord[] = [];
  let offeredVersions: number[] | null = null;
  let redeemInUpgrade: boolean | null = null;
  const socketUrls: string[] = [];
  let selection: ManyPaneClientDiagnostics["selection"] = null;
  let stream: Stream | null = null;
  /** #978: Home parks the stream; every seeded pane is told `hidden` until back(). */
  let parked = false;
  const watchers = new Set<() => void>();
  const notify = (): void => {
    for (const watcher of [...watchers]) watcher();
  };
  /** The last open's capabilities answer, reused by reconnect() (the app caches it per daemon instance). */
  let capabilityAnswer: {
    readonly daemonVersion: string | null;
    readonly nativeSurfaces: boolean;
    readonly manyPaneGranted: boolean;
  } | null = null;
  let lastHostClientId: string | null = null;

  const paneCounter = (pane: string): MutablePane => {
    let counter = paneCounters.get(pane);
    if (!counter) {
      counter = { seeds: 0, reseeds: 0, patches: 0, commits: 0, bytesIn: 0 };
      paneCounters.set(pane, counter);
    }
    return counter;
  };

  const fault = (message: string): void => {
    faults.push(message);
    stream?.onProgress?.();
  };

  const post = async (
    path: string,
    body: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<unknown> => {
    wire.httpRequests += 1;
    wire.httpBytesOut += utf8Length(body);
    const response = await fetch(new URL(path, address.baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${address.ownerToken}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body,
      redirect: "error",
      cache: "no-store",
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    wire.httpBytesIn += bytes.byteLength;
    if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  };

  /** One client frame through the library when it has handed out its client, else the socket. */
  const sendFrame = (current: Stream, frame: unknown): void => {
    if (current.ended || current.ws.readyState !== WebSocket.OPEN) return;
    current.ws.send(JSON.stringify(PaneStreamClientFrameSchemaZ.parse(frame)));
  };

  const sendAck = (current: Stream, ack: TerminalDeliveryAck): void => {
    if (current.runtime) current.runtime.ack(ack);
    else sendFrame(current, { type: "terminal-delivery-ack", ack });
  };

  const followVisibility = (current: Stream): void => {
    if (current.ended) return;
    let onScreen: ReadonlySet<string> | undefined = parked ? new Set<string>() : undefined;
    if (!parked)
      for (const panes of current.layouts.values())
        if (panes.has(options.selectedPane)) {
          onScreen = panes;
          break;
        }
    if (!onScreen) return;
    for (const [pane, decode] of current.decoders) {
      const { state } = decode;
      if (!state.canonicalSnapshot || state.incarnation === null) continue;
      const nonce = state.negotiated.deliveryNonce;
      const visible = onScreen.has(pane);
      const prior = current.told.get(pane);
      const told = prior && prior.nonce === nonce ? prior.visible : true;
      if (told === visible) {
        current.told.set(pane, { nonce, visible });
        continue;
      }
      const visibility: TerminalDeliveryVisibility = visible ? "visible" : "hidden";
      const target = {
        workspaceName: current.workspaceName,
        pane,
        generation: state.negotiated.generation,
        incarnation: state.incarnation,
        deliveryNonce: nonce,
      };
      if (current.runtime) current.runtime.setVisibility(target, visibility);
      else sendFrame(current, { type: "terminal-delivery-visibility", ...target, visibility });
      current.told.set(pane, { nonce, visible });
      visibilityLog.push({ atMs: performance.now(), pane, visibility });
    }
    for (const pane of current.told.keys())
      if (!current.decoders.has(pane)) current.told.delete(pane);
  };

  const gridText = (decode: PaneDecode): string => {
    const snapshot = decode.state.canonicalSnapshot;
    if (!snapshot) return "";
    return snapshot.grid.map((row) => row.cells.map((cell) => cell.grapheme).join("")).join("\n");
  };

  const onCommitted = (current: Stream, pane: string, decode: PaneDecode): void => {
    if (current.waiters.size > 0) {
      const text = gridText(decode);
      for (const waiter of current.waiters)
        if (waiter.pane === pane && text.includes(waiter.marker))
          waiter.settle({ ok: true, sentAtMs: waiter.sentAtMs, echoAtMs: performance.now() });
    }
    followVisibility(current);
    current.onProgress?.();
    notify();
  };

  const negotiate = (
    current: Stream,
    pane: string,
    result: TerminalDeliveryNegotiationResult,
  ): void => {
    if (!result.accepted) {
      current.decoders.delete(pane);
      fault(`${pane}: negotiation refused (${result.reason})`);
      return;
    }
    negotiatedEncodings.set(pane, result.negotiated.encoding);
    const fresh = createTerminalDeliveryClientState(result.negotiated, current.workspaceName, pane);
    const held = current.held.get(pane);
    current.held.delete(pane);
    const resumed = current.readyResumed.get(pane);
    current.readyResumed.delete(pane);
    const state = resumedState(fresh, held, resumed);
    current.decoders.set(pane, { state, assembler: null, seeded: state !== fresh });
    if (state === fresh) {
      if (resumed) current.resumeMismatches.add(pane);
      return;
    }
    current.resumed.add(pane);
    followVisibility(current);
    current.onProgress?.();
    notify();
  };

  const receive = (current: Stream, pane: string, message: TerminalDeliveryServerMessage): void => {
    const decode = current.decoders.get(pane);
    if (!decode) return fault(`${pane}: delivery before negotiation`);
    if (message.type === "terminal.delivery.fault")
      return fault(`${pane}: daemon fault ${message.reason}`);
    try {
      if (message.type === "terminal.delivery") {
        decode.state = admitTerminalDeliveryEnvelope(decode.state, message);
        if (decode.state.failed) return fault(`${pane}: envelope refused`);
        decode.assembler = new TerminalDeliveryAssembler(message);
        return;
      }
      if (message.type !== "terminal.delivery.chunk")
        return fault(`${pane}: unexpected ${message.type}`);
      if (!decode.assembler) return fault(`${pane}: chunk without envelope`);
      decode.state = admitTerminalDeliveryChunk(decode.state, message);
      if (decode.state.failed) return fault(`${pane}: chunk refused`);
      decode.assembler.write(message);
      const inFlight = decode.state.inFlight;
      if (!inFlight || decode.state.nextChunk !== inFlight.chunkCount) return;
      const result = commitTerminalDelivery(
        decode.state,
        completeTerminalDelivery(decode.state, decode.assembler),
      );
      decode.state = result.state;
      decode.assembler = null;
      sendAck(current, result.ack);
      const counter = paneCounter(pane);
      counter.commits += 1;
      if (inFlight.frame === "seed") {
        counter.seeds += 1;
        const key = `${pane}\0${inFlight.deliveryNonce}`;
        if (seenNonces.has(key)) counter.reseeds += 1;
        else seenNonces.add(key);
        decode.seeded = true;
      } else if (inFlight.frame === "patch") counter.patches += 1;
      onCommitted(current, pane, decode);
    } catch (error) {
      fault(`${pane}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const layoutKey = (frame: Extract<PaneStreamServerFrame, { type: "layout" }>): string =>
    frame.semanticWindowId ?? `unverified:${frame.panes.map((row) => row.pane ?? "").join(",")}`;
  const layoutPanes = (frame: Extract<PaneStreamServerFrame, { type: "layout" }>) =>
    new Set(frame.panes.flatMap((row) => (row.pane === null ? [] : [row.pane])));

  /** A socket that counts every frame and carries the redeem in its upgrade. */
  const createSocket = (
    descriptor: PaneStreamIssueDescriptor,
    headers: Readonly<Record<string, string>>,
    onClose: (event: StreamClose) => void,
    onReady: ReadyListener,
  ): { readonly socket: PaneStreamClientSocket; readonly ws: WebSocket } => {
    const redeem = JSON.stringify(
      PaneStreamRedeemFrameSchemaZ.parse({
        type: "redeem",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        ticket: descriptor.redemptionTicket,
        requestId: descriptor.requestId,
        daemonInstanceId: descriptor.daemonInstanceId,
      }),
    );
    wire.wsUpgrades += 1;
    // Local route: the issued URL as is. SSH route: the app's rule, same origin check, forwarded host.
    const url = paneStreamSocketUrl(
      { baseUrl: address.baseUrl, remoteSocketOrigin: address.remoteSocketOrigin },
      descriptor.webSocketUrl,
    );
    socketUrls.push(url);
    const ask = compressionAsk(address);
    const ws = new WebSocket(url, [descriptor.subprotocol], {
      origin: headers.Origin,
      headers: {
        "X-Tmux-Ide-Host-Client-Id": headers["X-Tmux-Ide-Host-Client-Id"]!,
        "X-Tmux-Ide-Request-Id": headers["X-Tmux-Ide-Request-Id"]!,
        [REDEEM_HEADER]: Buffer.from(redeem, "utf8").toString("base64url"),
        ...ask,
      },
      perMessageDeflate: false,
    });
    let carried = false;
    let redeemSkipped = false;
    // #991: set when the daemon answered our ask; then every data frame is compressed.
    let inflate: ReturnType<typeof paneStreamInflater> | null = null;
    const messageListeners = new Map<unknown, (event: unknown) => void>();
    let heardAtMs = performance.now();
    let outstandingPing: Buffer | null = null;
    let localClose: string | null = null;
    const ping = (): void => {
      if (outstandingPing || ws.readyState !== WebSocket.OPEN) return;
      outstandingPing = randomBytes(8);
      wire.wsFramesOut += 1;
      wire.wsBytesOut += outstandingPing.byteLength;
      ws.ping(outstandingPing);
    };
    const pinger = setInterval(ping, PING_EVERY_MS);
    pinger.unref();
    ws.on("upgrade", (response) => {
      carried = response.headers[REDEEM_HEADER] === "accepted";
      redeemInUpgrade = carried;
      if (
        ask[COMPRESSION_HEADER] === DEFLATE_V1 &&
        response.headers[COMPRESSION_HEADER] === DEFLATE_V1
      )
        inflate = paneStreamInflater();
    });
    ws.on("message", (data, isBinary) => {
      heardAtMs = performance.now();
      const bytes = rawLength(data);
      wire.wsFramesIn += 1;
      wire.wsBytesIn += bytes;
      if (isBinary) wire.wsBinaryFramesIn += 1;
      else wire.wsTextFramesIn += 1;
      // Bytes count as they came on the wire; the pane is read from the inflated message.
      const message = inflate ? inflate(rawBytes(data)) : { binary: isBinary, payload: data };
      const pane = framePane(message.payload, message.binary);
      if (pane !== null) paneCounter(pane).bytesIn += bytes;
      // #978: this listener runs before the library's, which drops `resumed`.
      if (!message.binary && pane !== null) readyFrame(message.payload, onReady);
      if (!inflate) return;
      const payload = message.payload as Buffer;
      const inflated = message.binary
        ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
        : payload.toString("utf8");
      for (const listener of [...messageListeners.values()]) listener({ data: inflated });
    });
    ws.on("ping", (data) => {
      heardAtMs = performance.now();
      wire.wsFramesIn += 1;
      wire.wsBytesIn += data.byteLength;
      // ws answers with a pong of the same payload.
      wire.wsFramesOut += 1;
      wire.wsBytesOut += data.byteLength;
    });
    ws.on("pong", (data) => {
      heardAtMs = performance.now();
      wire.wsFramesIn += 1;
      wire.wsBytesIn += data.byteLength;
      if (outstandingPing && Buffer.compare(outstandingPing, data) === 0) outstandingPing = null;
    });
    ws.on("close", (code, reason) => {
      clearInterval(pinger);
      const text = reason.toString("utf8");
      onClose({
        atMs: performance.now(),
        code,
        reason: localClose !== null && text === "" ? `local: ${localClose}` : text,
      });
    });
    // An 'error' with no listener is an uncaught exception; 'close' follows it.
    ws.on("error", () => undefined);

    type Listener = Parameters<PaneStreamClientSocket["addEventListener"]>[1];
    type EventType = Parameters<PaneStreamClientSocket["addEventListener"]>[0];
    const wrapped = new Map<Listener, (event: unknown) => void>();
    const socket: PaneStreamClientSocket = {
      get readyState() {
        return ws.readyState;
      },
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      get binaryType() {
        return ws.binaryType;
      },
      set binaryType(value: string | undefined) {
        if (value === "arraybuffer" || value === "nodebuffer" || value === "fragments")
          ws.binaryType = value;
      },
      addEventListener(type: EventType, listener: Listener) {
        const forward = (event: unknown): void => {
          const fields = event as { data?: unknown; code?: number; reason?: string };
          listener({
            ...(fields.data === undefined ? {} : { data: fields.data }),
            ...(fields.code === undefined ? {} : { code: fields.code }),
            ...(fields.reason === undefined ? {} : { reason: fields.reason }),
          });
        };
        if (type !== "message") {
          wrapped.set(listener, forward);
          ws.addEventListener(type, forward);
          return;
        }
        // #991: a compressed stream's messages come inflated, from the wire listener.
        messageListeners.set(listener, forward);
        const gate = (event: unknown): void => {
          if (!inflate) forward(event);
        };
        wrapped.set(listener, gate);
        ws.addEventListener(type, gate);
      },
      removeEventListener(type: EventType, listener: Listener) {
        const forward = wrapped.get(listener);
        if (!forward) return;
        wrapped.delete(listener);
        messageListeners.delete(listener);
        ws.removeEventListener(type, forward);
      },
      send(data: string) {
        if (carried && !redeemSkipped && data === redeem) {
          redeemSkipped = true;
          return;
        }
        wire.wsFramesOut += 1;
        wire.wsBytesOut += utf8Length(data);
        ws.send(data);
        if (performance.now() - heardAtMs >= QUIET_MS) ping();
      },
      close(code?: number, reason?: string) {
        localClose = `${code ?? ""} ${reason ?? ""}`.trim();
        ws.terminate();
      },
    };
    return { socket, ws };
  };

  const askCapabilities = async (): Promise<NonNullable<typeof capabilityAnswer>> => {
    const capabilities = (await post(
      `/api/v2/capabilities?nativeSurfaces=1${options.manyPane ? "&manyPane=1" : ""}`,
      "{}",
      {},
    )) as {
      readonly daemon?: { readonly productVersion?: unknown };
      readonly capabilities?: {
        readonly nativeSurfaces?: {
          readonly supported?: unknown;
          readonly protocolVersion?: unknown;
        };
        readonly manyPane?: {
          readonly supported?: unknown;
          readonly protocolVersion?: unknown;
        };
      };
    };
    const native = capabilities.capabilities?.nativeSurfaces;
    // 126 only when asked for and granted: any other daemon gets today's offer (#975, owner Q2).
    const grant = capabilities.capabilities?.manyPane;
    capabilityAnswer = {
      daemonVersion:
        typeof capabilities.daemon?.productVersion === "string"
          ? capabilities.daemon.productVersion
          : null,
      nativeSurfaces: native?.supported === true && native.protocolVersion === 116,
      manyPaneGranted:
        options.manyPane === true &&
        grant?.supported === true &&
        grant.protocolVersion === PANE_STREAM_MANY_PANE_CAPABILITY_VERSION,
    };
    return capabilityAnswer;
  };

  /**
   * open() and reconnect(): an issue, the socket, and every on-screen pane
   * based (seeded, or resumed from the held state). open() always asks for
   * capabilities and a new host client id; reconnect() reuses both.
   */
  const connect = async (
    mode: { readonly kind: "open" } | { readonly kind: "reconnect"; readonly resume: boolean },
  ): Promise<ReconnectResult> => {
    if (stream && !stream.ended) throw new Error("A stream is already open");
    parked = false;
    const startedAtMs = performance.now();
    const before = { ...wire };
    const answered =
      mode.kind === "reconnect" && capabilityAnswer ? capabilityAnswer : await askCapabilities();
    const manyPane = answered.manyPaneGranted;
    offeredVersions = clientOfferedVersions(answered.daemonVersion, answered.nativeSurfaces);
    if (manyPane) offeredVersions.push(PANE_STREAM_MANY_PANE_CAPABILITY_VERSION);
    const terminalDelivery: TerminalDeliveryOffer = {
      protocolVersions: offeredVersions,
      encodings: ["semantic-compact-v1"],
      richPlacements: true,
    };
    const held = new Map<string, TerminalDeliveryClientState>();
    if (mode.kind === "reconnect")
      for (const [pane, decode] of stream?.decoders ?? []) held.set(pane, decode.state);
    const cursors = mode.kind === "reconnect" && mode.resume && manyPane ? resumeCursors(held) : [];
    const requestId = randomUUID();
    const hostClientId =
      mode.kind === "reconnect" && lastHostClientId ? lastHostClientId : `gpui:${randomUUID()}`;
    lastHostClientId = hostClientId;
    const answer = (await post(
      `/api/v1/tmux-servers/${encodeURIComponent(address.serverId)}/${encodeURIComponent(address.generation)}/sessions/${encodeURIComponent(address.liveSessionId)}/attach`,
      JSON.stringify({
        version: 1,
        preferredPane: options.selectedPane,
        maxPanes: MAX_PANES,
        issue: {
          requestId,
          expectedDaemonInstanceId: address.generation,
          stream: {
            protocolVersion: 2,
            viewerMode: "interactive",
            terminalDelivery,
            // The attach route fills `visible` with the selected pane's window.
            ...(manyPane
              ? { manyPane: { warm: [], ...(cursors.length ? { resume: cursors } : {}) } }
              : {}),
          },
        },
      }),
      {
        Origin: ORIGIN,
        "X-Tmux-Ide-Request-Id": requestId,
        "X-Tmux-Ide-Expected-Daemon-Instance-Id": address.generation,
        "X-Tmux-Ide-Host-Client-Id": hostClientId,
      },
    )) as {
      readonly workspaceName?: unknown;
      readonly selection?: {
        readonly semanticWindowId: string | null;
        readonly panes: readonly string[];
        readonly selectedPane: string;
      } | null;
      readonly issue?: unknown;
    };
    if (!answer.selection || answer.issue === undefined || answer.issue === null)
      throw new Error("Attach chose no stream");
    if (typeof answer.workspaceName !== "string") throw new Error("Attach named no workspace");
    const issued = PaneStreamIssueResultSchemaZ.parse(answer.issue);
    if (issued.status !== "issued") throw new Error(`Attach refused: ${issued.error.code}`);
    const descriptor = issued.descriptor;
    if (!descriptor.panes.includes(options.selectedPane))
      throw new Error("The selected pane is not in the issued stream");
    selection = { panes: [...descriptor.panes], window: answer.selection.semanticWindowId };

    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
    let current!: Stream;
    const onClose = (event: StreamClose): void => {
      closes.push(event);
      current.ended = true;
      for (const waiter of current.waiters)
        waiter.settle({ ok: false, sentAtMs: waiter.sentAtMs, reason: "closed" });
      current.onProgress?.();
      resolveClosed();
      notify();
    };
    let created: ReturnType<typeof createSocket> | null = null;
    const stopAll = (): void => {
      if (created && created.ws.readyState !== WebSocket.CLOSED) created.ws.terminate();
    };
    const connecting = connectIssuedPaneStreamRuntimeClient(
      {
        origin: ORIGIN,
        hostClientId,
        requestInitialInputAuthority: true,
        stream: {
          protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
          workspaceName: answer.workspaceName,
          panes: [...descriptor.panes],
          viewerMode: "interactive",
          terminalDelivery,
        },
        createSocket: (issuedDescriptor, headers) => {
          created = createSocket(issuedDescriptor, headers, onClose, (pane, resumed) =>
            current.readyResumed.set(pane, resumed),
          );
          current = {
            ws: created.ws,
            closed,
            runtime: null,
            workspaceName: String(answer.workspaceName),
            panes: new Set(issuedDescriptor.panes),
            decoders: new Map(),
            layouts: new Map(),
            told: new Map(),
            waiters: new Set(),
            ended: false,
            onProgress: null,
            held,
            readyResumed: new Map(),
            resumed: new Set(),
            resumeMismatches: new Set(),
          };
          stream = current;
          return created.socket;
        },
        onNegotiated: (pane, result) => negotiate(current, pane, result),
        onTerminalDelivery: (pane, message) => receive(current, pane, message),
        onLayout: (frame) => {
          current.layouts.set(layoutKey(frame), layoutPanes(frame));
          followVisibility(current);
        },
        onLayoutSnapshot: (frame) => {
          current.layouts.clear();
          for (const layout of frame.layouts)
            current.layouts.set(layoutKey(layout), layoutPanes(layout));
          followVisibility(current);
        },
        onTopology: (frame) => {
          current.panes = new Set(frame.panes);
          for (const pane of frame.removed) current.decoders.delete(pane);
          current.onProgress?.();
        },
        onTerminalGraphics: () => undefined,
        // The daemon reopens a faulted pane; its next terminal-delivery-ready
        // goes to onNegotiated, which starts that pane's decoder afresh.
        onPaneFault: (frame) => {
          paneFaults.push({
            atMs: performance.now(),
            pane: frame.pane,
            reason: frame.reason,
            retryInMs: frame.retryInMs,
          });
          current.decoders.delete(frame.pane);
        },
        onFault: (error) => fault(error.message),
      },
      descriptor,
    );
    // With 126 only the selected window's panes are seeded on open; the
    // others are status panes and get no seed until they are made visible.
    const onScreen = (): ReadonlySet<string> | undefined =>
      [...current.layouts.values()].find((panes) => panes.has(options.selectedPane));
    const everySeeded = (): boolean => {
      const expected = manyPane ? onScreen() : current.panes;
      return (
        expected !== undefined &&
        [...expected].every((pane) => current.decoders.get(pane)?.seeded === true)
      );
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      const allSeededAtMs = await new Promise<number>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Open timed out after ${options.openTimeoutMs} ms`)),
          options.openTimeoutMs,
        );
        let ready = false;
        const check = (): void => {
          if (current.ended) reject(new Error(`Stream closed during open: ${faults.join("; ")}`));
          else if (ready && everySeeded()) resolve(performance.now());
        };
        connecting.then(
          (runtime) => {
            current.runtime = runtime;
            ready = true;
            current.onProgress = check;
            followVisibility(current);
            check();
          },
          (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
        );
      });
      return {
        startedAtMs,
        manyPane,
        allSeededAtMs,
        spent: wireDelta(wire, before),
        cursors: cursors.length,
        resumed: [...current.resumed],
        resumeMismatches: [...current.resumeMismatches],
      };
    } catch (error) {
      stopAll();
      if (created) await closed;
      throw error;
    } finally {
      clearTimeout(timer);
      if (stream === current && current) current.onProgress = null;
    }
  };

  const open = async (): Promise<OpenResult> => {
    const { startedAtMs, manyPane, allSeededAtMs, spent } = await connect({ kind: "open" });
    return { startedAtMs, manyPane, allSeededAtMs, spent };
  };

  const reconnect = (resumeOptions: { readonly resume: boolean }): Promise<ReconnectResult> => {
    if (!stream) throw new Error("reconnect() needs an earlier stream");
    return connect({ kind: "reconnect", resume: resumeOptions.resume });
  };

  /** Park or promote on the same socket (#978); only panes with a committed state are told. */
  const setParked = (value: boolean): void => {
    parked = value;
    if (stream && !stream.ended) followVisibility(stream);
  };

  const drop = async (): Promise<void> => {
    const current = stream;
    if (!current) return;
    if (!current.ended) current.ws.terminate();
    await current.closed;
  };

  const whenCurrent = (check: () => boolean, timeoutMs: number): Promise<number> =>
    new Promise<number>((resolve, reject) => {
      if (check()) return resolve(performance.now());
      const watcher = (): void => {
        if (!check()) return;
        watchers.delete(watcher);
        clearTimeout(timer);
        resolve(performance.now());
      };
      const timer = setTimeout(() => {
        watchers.delete(watcher);
        reject(new Error(`not current after ${timeoutMs} ms`));
      }, timeoutMs);
      watchers.add(watcher);
    });

  const echo = async (pane: string, marker: string, timeoutMs: number): Promise<EchoSample> => {
    const current = stream;
    if (!current || current.ended || !current.runtime) {
      const now = performance.now();
      return { ok: false, sentAtMs: now, reason: "closed" };
    }
    const decode = current.decoders.get(pane);
    if (!decode || decode.state.incarnation === null)
      throw new Error(`Pane ${pane} has no committed delivery`);
    const runtime = current.runtime;
    return await new Promise<EchoSample>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const sentAtMs = performance.now();
      const waiter: EchoWaiter = {
        pane,
        marker,
        sentAtMs,
        settle: (sample) => {
          if (!current.waiters.delete(waiter)) return;
          clearTimeout(timer);
          resolve(sample);
        },
      };
      current.waiters.add(waiter);
      timer = setTimeout(
        () => waiter.settle({ ok: false, sentAtMs, reason: "timeout" }),
        timeoutMs,
      );
      runtime
        .sendTerminalInput(
          { workspaceName: current.workspaceName, semanticPaneId: pane },
          { kind: "text", data: marker },
          undefined,
          undefined,
          runtime.supportsInputLifetime
            ? {
                generation: decode.state.negotiated.generation,
                incarnation: decode.state.incarnation!,
              }
            : undefined,
        )
        .then(
          (result) => {
            if (result !== "ok") fault(`${pane}: input ${result}`);
          },
          (error: unknown) =>
            fault(`${pane}: input ${error instanceof Error ? error.message : String(error)}`),
        );
    });
  };

  const close = async (): Promise<void> => {
    const current = stream;
    if (!current) return;
    if (!current.ended) {
      if (current.runtime) current.runtime.close();
      else current.ws.terminate();
    }
    await current.closed;
  };

  const counters = (): ClientCounters => ({
    wire: { ...wire },
    panes: Object.fromEntries([...paneCounters].map(([pane, counter]) => [pane, { ...counter }])),
    closes: [...closes],
    paneFaults: [...paneFaults],
  });

  const paneText = (pane: string): string | null => {
    const decode = stream?.decoders.get(pane);
    return decode?.seeded ? gridText(decode) : null;
  };

  const replicaHistoryRows = (): Record<string, number> => {
    const rows: Record<string, number> = {};
    for (const [pane, decode] of stream?.decoders ?? []) {
      const snapshot = decode.state.canonicalSnapshot;
      if (!decode.seeded || !snapshot) continue;
      rows[pane] = snapshot.history.length + (decode.state.historyUnloaded?.rows ?? 0);
    }
    return rows;
  };

  return {
    open,
    echo,
    counters,
    paneText,
    close,
    replicaHistoryRows,
    home: () => setParked(true),
    back: () => setParked(false),
    drop,
    reconnect,
    whenCurrent,
    diagnostics: () => ({
      offeredVersions,
      negotiatedEncodings: Object.fromEntries(negotiatedEncodings),
      redeemInUpgrade,
      visibility: [...visibilityLog],
      faults: [...faults],
      selection,
      socketUrls: [...socketUrls],
    }),
  };
}
