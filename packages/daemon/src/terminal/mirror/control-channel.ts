import {
  exactName,
  exactTargetAsync,
  needsId,
  type ExactTarget,
} from "@tmux-ide/tmux-bridge/session-target";
import { TEXT_REPLY_STUCK, TextReplyEnd, watchTextReplyEnd } from "./text-reply-end.ts";
import { tmuxArguments } from "../../lib/tmux-command-line.ts";
import { boundedTmuxRead } from "../../lib/bounded-tmux-read.ts";
import { withBundledTmuxResources } from "../../lib/bundled-tmux.ts";
import { resolveTmuxExecutable } from "../../lib/tmux-client-execution.ts";
/**
 * The MirrorService's tmux control-mode channel (m43 card 1).
 *
 * One channel per session, spawned with the flood-spike's VERIFIED policy:
 * `attach -f ignore-size,pause-after=2,active-pane` keeps this retained
 * observer size-passive, bounds server-side buffering for a stalled reader
 * (~2s x output rate), and switches pane bytes to the
 * `%extended-output` framing whose age field is fall-behind telemetry. Both
 * framings are parsed (`parseControlLine` — shared with the TUI mirror, which
 * never sets pause flags and so never sees the extended framing).
 *
 * The pure {@link ControlChannelCore} owns protocol state: the line splitter,
 * the pending-reply FIFO, and SYNCHRONOUS dispatch. Reply callbacks fire
 * inline from the read loop — never from a promise continuation — because the
 * seed recipe's discard-until-reply gate is only gapless if the state flips
 * before the next `%output` line of the same chunk is processed.
 *
 * Disposal hygiene (spike-verified): resume a stalled reader, write
 * `detach-client`, and only escalate to signals after the server has had its
 * chance to detach us — killing the reader first can wedge the server.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Writable } from "node:stream";
import { shellEscape } from "../../lib/shell.ts";
import type { NativeTmuxServerIdentity } from "../../lib/tmux-server-generation-runner.ts";
import {
  NativeJournalIdentitySchemaZ,
  type NativeJournalIdentity,
  type NativeOperationIdentity,
} from "@tmux-ide/contracts";
import { nativeOperationWrapperArgs } from "../../lib/native-operation-command.ts";
import { decodeNativeOperationReply } from "../../lib/native-operation-reply.ts";
import { parseControlLine, type ControlEvent } from "../protocol/control.ts";
import { watchDrain } from "./drain-watch.ts";
import { SilenceGuard } from "./silence-guard.ts";

const NATIVE_VIEWER_PRIMITIVES = new Set([
  "send-keys",
  "capture-pane",
  "paste-buffer",
  "send-prefix",
  "set-option",
  "display-message",
]);

export interface ControlReply {
  ok: boolean;
  lines: string[];
}

/** Optional proof transport; terminal results and attribution validity are separate. */
export interface NativeViewerControlReply extends ControlReply {
  readonly metadataStatus: "valid" | "invalid" | "unavailable";
  readonly acknowledgement: NativeOperationIdentity | null;
}
export interface NativeViewerControlRequest {
  readonly operationId: string;
  readonly paneId: string;
  readonly paneBirthId: string;
  readonly commands: readonly (readonly string[])[];
  readonly resultIndex: number;
  readonly limits: ControlReplyLimits;
  readonly onAcknowledgement?: (acknowledgement: NativeOperationIdentity) => void;
}
export interface NativeViewerControlOptions {
  /** Supplied only after the owner proved strict transport AND pane guard capability. */
  readonly serverEpoch: string;
  readonly onIdentity: (identity: NativeJournalIdentity) => boolean;
  readonly onRetired: () => void;
}
interface NativeWrapperReplyState {
  readonly expected: NativeJournalIdentity & { readonly operationId: string };
  readonly resultIndex: number;
  readonly onReply: (reply: NativeViewerControlReply) => void;
  readonly onAcknowledgement?: (acknowledgement: NativeOperationIdentity) => void;
  acknowledgement: NativeOperationIdentity | null;
  metadataStatus: NativeViewerControlReply["metadataStatus"];
  settled: boolean;
}

/** Consumer exceptions cannot interrupt parsing or settlement of other FIFO requests. */
function notifyNativeWrapper(
  state: NativeWrapperReplyState,
  reply: NativeViewerControlReply,
): void {
  try {
    state.onReply(reply);
  } catch {
    // The request is already settled; keep draining the transport without replaying it.
  }
}

export interface ControlReplyLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

interface ReplyBudget {
  limits: ControlReplyLimits;
  bytes: number;
  overflowed: boolean;
  lines: string[];
}

export type AtomicPaneSnapshotFailureReason =
  | "busy"
  | "channel-exit"
  | "foreign-sentinel"
  | "duplicate-sentinel"
  | "sentinel-order"
  | "capture-byte-cap"
  | "capture-line-cap"
  | "cursor-cardinality"
  | "cursor-byte-cap"
  | "unexpected-post-line"
  | "marker-rejected"
  | "timeout"
  | "retired";

export interface AtomicPaneSnapshotResult {
  /** Present only for an owned pause hook; an already-paused target emits no new notification.
   * The caller must authenticate the live target and exact nonwaiting hook body. */
  readonly pauseObserved?: boolean;
  readonly ok: boolean;
  readonly captureLines: readonly string[];
  /** Optional second representation; bounded together with captureLines. */
  readonly ansiCaptureLines?: readonly string[];
  readonly cursorLine: string | null;
  readonly continueObserved: boolean;
  readonly statusObserved: boolean;
  readonly observerEmissionObserved: boolean;
  readonly started: boolean;
  readonly lastCompletedOrdinal: number;
  readonly captureLineCount: number;
  readonly captureByteCount: number;
  readonly failureReason: AtomicPaneSnapshotFailureReason | null;
}

export interface AtomicPaneSnapshotProgress {
  readonly started: boolean;
  readonly lastCompletedOrdinal: number;
  readonly captureLineCount: number;
  readonly captureByteCount: number;
  readonly continueObserved: boolean;
  readonly statusObserved: boolean;
  readonly observerEmissionObserved: boolean;
}

export interface AtomicPaneSnapshotCollector {
  /** Pause uses start / refresh-client :pause / complete, sharing this sole wire owner. */
  readonly kind?: "snapshot" | "pause";
  /** The capture is `-R`: encoded cells, which a program cannot make read like framing. */
  readonly encodedCapture?: boolean;
  /** Adds ANSI capture / ansi-capture-end after capture-end, before cursor. */
  readonly dualCapture?: boolean;
  readonly nonce: string;
  readonly runtimePaneId: string;
  readonly maxCaptureBytes: number;
  readonly maxCaptureLines: number;
  readonly maxCursorBytes: number;
  /** Number of silent synchronous observer commands between continue and the
   * marker-unset command (production: set-buffer + wait-for -S). */
  readonly observerCommandCount: number;
  /** Authenticated, bounded forward progress for the currently armed owner. */
  readonly onProgress?: (progress: AtomicPaneSnapshotProgress) => void;
  readonly onSettled: (result: AtomicPaneSnapshotResult) => void;
  /** Sole wire-ownership release signal; failed/retired work requires a FIFO fence or exit. */
  readonly onDrained?: (reason: "complete" | "fence" | "channel-exit", replyBytes: number) => void;
}

const ATOMIC_CAPTURE_BYTE_HARD_CAP = 16 * 1024 * 1024;
// Budget row bookkeeping separately from wire bytes (64 bytes per retained
// line). A fixed 8192-row ceiling rejected small captures of ordinary history.
// Both the wire-byte cap and this finite allocation bound remain enforced.
const ATOMIC_CAPTURE_LINE_HARD_CAP = ATOMIC_CAPTURE_BYTE_HARD_CAP / 64;
const ATOMIC_CURSOR_BYTE_HARD_CAP = 1_024;
const ATOMIC_PREFIX = "%tmux-ide-atomic-v1 ";
/** In the hook body the marker follows the end at once: more than this is rows. */
const COLLECTOR_HELD_BYTES = 64 * 1024;
/** Longer than any framing line: more of an abandoned row is never needed. */
const RETIRED_ROW_BYTES = 64 * 1024;

export interface MirrorChannelHandlers {
  /** Live pane bytes, both framings decoded. `ageMs` is null for plain
   *  `%output` and the server-buffer age for `%extended-output`. */
  onOutput: (
    pane: string,
    data: Uint8Array,
    ageMs: number | null,
    timing?: MirrorOutputTiming,
  ) => void;
  onNotify: (name: string, rest: string) => void;
  onExit: (reason: string | null) => void;
}

/**
 * Daemon-local timing for one complete control-mode output line. This stays
 * optional so production avoids clocks entirely when runtime observability is
 * disabled. `receivedAtMicros` is the child stdout callback which supplied
 * the beginning of the line; `parsedAtMicros` is immediately after protocol
 * parsing and before the semantic pane feed is notified.
 */
export interface MirrorOutputTiming {
  readonly receivedAtMicros: number;
  readonly parsedAtMicros: number;
}

/** The io surface the session channel drives; tests inject a fake. */
export interface MirrorChannelIo {
  /** Outstanding control replies before a new command is written. */
  readonly pendingCount?: number;
  start(): Promise<void>;
  readonly nativeViewerIdentity?: NativeJournalIdentity | null;
  commandNativeViewerInline?(
    request: NativeViewerControlRequest,
    onReply: (reply: NativeViewerControlReply) => void,
  ): boolean;
  /** Reply-matched command; resolution order follows the wire FIFO but the
   *  continuation is a microtask — use ONLY where output ordering is moot
   *  (identity join, stamping, window listing). */
  request(cmd: string): Promise<string[]>;
  /** Reply-matched command whose callback fires SYNCHRONOUSLY in channel read
   *  order — the seed recipe's primitive. */
  commandInline(cmd: string, onReply: (reply: ControlReply) => void): void;
  commandBoundedInline?(
    cmd: string,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
  ): void;
  /** Atomic command-list with one reply block per command; selects the block
   *  delivered to the synchronous callback and discards the rest. */
  commandListInline(
    cmd: string,
    replyCount: number,
    resultIndex: number,
    onReply: (reply: ControlReply) => void,
  ): void;
  commandListBoundedInline?(
    cmd: string,
    replyCount: number,
    resultIndex: number,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
    /** Collect every block from this one to the result, in order. */
    firstIndex?: number,
  ): void;
  /**
   * As commandListBoundedInline, for a result block that holds a pane's text
   * (`capture-pane -p` without `-R`). Never read such text any other way: the
   * program in the pane could end the reply itself ({@link TextReplyEnd}).
   * The other panes' output waits until the end is proven, so first ask whether
   * a hook would hold that up ({@link hookMayWait}). A read that gets stuck
   * closes the channel and answers with TEXT_REPLY_STUCK.
   */
  commandListTextInline?(
    cmd: string,
    replyCount: number,
    resultIndex: number,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
    firstIndex?: number,
  ): void;
  /** Bytes received from tmux so far, of every kind. */
  receivedBytes?(): number;
  /** Arm the single raw hook-body collector before invoking its hook. Raw
   * capture rows are consumed before ordinary control notification parsing. */
  armAtomicPaneSnapshotCollector?(spec: AtomicPaneSnapshotCollector, timeoutMs: number): boolean;
  retireAtomicPaneSnapshotCollector?(nonce: string, reason?: AtomicPaneSnapshotFailureReason): void;
  /** Fire-and-forget (input fast path): the reply block is consumed and
   *  dropped, errors counted. */
  send(cmd: string, onReply?: (reply: ControlReply) => void): void;
  dispose(): Promise<void>;
}

type ReplySink =
  | { kind: "native-wrapper"; state: NativeWrapperReplyState; index: number; budget: ReplyBudget }
  | {
      kind: "bounded";
      limits: ControlReplyLimits;
      bytes: number;
      overflowed: boolean;
      lines: string[];
      onReply: (reply: ControlReply) => void;
    }
  | {
      kind: "promise";
      resolve: (lines: string[]) => void;
      reject: (err: Error) => void;
      lines: string[];
    }
  | { kind: "inline"; onReply: (reply: ControlReply) => void; lines: string[] }
  | {
      kind: "command-list";
      state: {
        readonly firstIndex: number;
        readonly resultIndex: number;
        readonly onReply: (reply: ControlReply) => void;
        readonly lines: string[];
        readonly leadingErrorLines: string[];
        leadingErrorBytes: number;
        settled: boolean;
        budget?: ReplyBudget;
        /** The result block holds a pane's text; this marker is printed after the list. */
        text?: { readonly marker: string; readonly end: TextReplyEnd };
      };
      readonly index: number;
    }
  | { kind: "discard"; onReply?: (reply: ControlReply) => void };

/**
 * PURE protocol state for one control-mode byte stream. Feed it latin1
 * chunks; it dispatches complete events synchronously to the handlers and the
 * pending-reply FIFO. Every write the owner makes MUST be paired with exactly
 * one {@link push} (every control-mode command produces exactly one
 * `%begin`/`%end|%error` block, so the FIFO stays aligned by construction).
 */
export class ControlChannelCore {
  private buffer = "";
  private droppingOversizedReplyLine = false;
  private received = 0;
  private bufferReceivedAtMicros: number | null = null;
  private inReply = false;
  private currentReplyNum: number | null = null;
  private currentReplyFlags: number | null = null;
  /** What followed `%begin `: the same text ends the block. */
  private currentReplyGuard = "";
  /** The greeting is the sole flags=0 block that belongs to pending work.
   *  Subsequent flags=0 blocks are tmux hook command results, emitted on the
   *  initiating control client but not caused by an input line. */
  private awaitingGreeting = true;
  private currentReplyConsumesPending = false;
  private readonly pending: ReplySink[] = [];
  private discardedErrors = 0;
  private failed = false;
  private atomicCollector: {
    spec: AtomicPaneSnapshotCollector;
    retired: boolean;
    settled: boolean;
    started: boolean;
    blockOrdinal: number;
    blockContentCount: number;
    textEnd: TextReplyEnd;
    captureLines: string[];
    ansiCaptureLines: string[];
    captureBytes: number;
    totalLines: number;
    totalBytes: number;
    cursorLine: string | null;
    continueObserved: boolean;
    pauseObserved: boolean;
    statusObserved: boolean;
    observerEmissionObserved: boolean;
    lastCompletedOrdinal: number;
    failureReason: AtomicPaneSnapshotFailureReason | null;
  } | null = null;

  constructor(
    private readonly handlers: MirrorChannelHandlers,
    private readonly nowMicros?: () => number,
  ) {}

  push(sink: ReplySink): void {
    this.pending.push(sink);
  }

  pushBounded(limits: ControlReplyLimits, onReply: (reply: ControlReply) => void): boolean {
    if (
      this.failed ||
      !Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes < 1 ||
      limits.maxBytes > ATOMIC_CAPTURE_BYTE_HARD_CAP ||
      !Number.isSafeInteger(limits.maxLines) ||
      limits.maxLines < 1 ||
      limits.maxLines > ATOMIC_CAPTURE_LINE_HARD_CAP
    )
      return false;
    this.pending.push({
      kind: "bounded",
      limits: { ...limits },
      bytes: 0,
      overflowed: false,
      lines: [],
      onReply,
    });
    return true;
  }

  pushCommandList(
    replyCount: number,
    resultIndex: number,
    onReply: (reply: ControlReply) => void,
    budget?: ReplyBudget,
    firstIndex = resultIndex,
    text?: { readonly marker: string; readonly end: TextReplyEnd },
  ): void {
    const state = {
      firstIndex,
      resultIndex,
      onReply,
      lines: budget?.lines ?? [],
      leadingErrorLines: [] as string[],
      leadingErrorBytes: 0,
      settled: false,
      budget,
      text,
    };
    for (let index = 0; index < replyCount; index += 1)
      this.pending.push({ kind: "command-list", state, index });
  }

  pushBoundedCommandList(
    count: number,
    index: number,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
    firstIndex = index,
    text?: { readonly marker: string; readonly end: TextReplyEnd },
  ): boolean {
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 64 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= count ||
      !Number.isSafeInteger(firstIndex) ||
      firstIndex < 0 ||
      firstIndex > index
    )
      return false;
    if (!this.pushBounded(limits, onReply)) return false;
    const budget = this.pending.pop() as Extract<ReplySink, { kind: "bounded" }>;
    this.pushCommandList(count, index, onReply, budget, firstIndex, text);
    // The marker's own block, whatever became of the list.
    if (text) this.pending.push({ kind: "discard" });
    return true;
  }

  /** Reserve wrapper acknowledgement plus fixed synchronous child replies as one group. */
  pushNativeWrapper(
    expected: NativeJournalIdentity & { readonly operationId: string },
    request: NativeViewerControlRequest,
    onReply: (reply: NativeViewerControlReply) => void,
  ): boolean {
    if (
      this.failed ||
      !Number.isSafeInteger(request.resultIndex) ||
      request.resultIndex < 0 ||
      request.resultIndex >= request.commands.length ||
      request.commands.length > 64 ||
      !Number.isSafeInteger(request.limits.maxBytes) ||
      request.limits.maxBytes < 1 ||
      request.limits.maxBytes > ATOMIC_CAPTURE_BYTE_HARD_CAP ||
      !Number.isSafeInteger(request.limits.maxLines) ||
      request.limits.maxLines < 1 ||
      request.limits.maxLines > ATOMIC_CAPTURE_LINE_HARD_CAP
    )
      return false;
    const state: NativeWrapperReplyState = {
      expected: { ...expected },
      resultIndex: request.resultIndex + 1,
      onReply,
      onAcknowledgement: request.onAcknowledgement,
      acknowledgement: null,
      metadataStatus: "unavailable",
      settled: false,
    };
    for (let index = 0; index <= request.commands.length; index++) {
      const limits =
        index === state.resultIndex
          ? { ...request.limits }
          : { maxBytes: 1024, maxLines: index === 0 ? 1 : 8 };
      this.pending.push({
        kind: "native-wrapper",
        state,
        index,
        budget: { limits, bytes: 0, overflowed: false, lines: [] },
      });
    }
    return true;
  }

  private currentBudget(): ReplyBudget | undefined {
    const head = this.currentReplyConsumesPending ? this.pending[0] : undefined;
    if (head?.kind === "bounded") return head;
    if (head?.kind === "native-wrapper") return head.budget;
    if (head?.kind === "command-list" && head.index <= head.state.resultIndex)
      return head.state.budget;
    return undefined;
  }

  get inputErrorCount(): number {
    return this.discardedErrors;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  armAtomicPaneSnapshotCollector(spec: AtomicPaneSnapshotCollector): boolean {
    if (this.failed || this.atomicCollector) return false;
    if (spec.kind !== undefined && spec.kind !== "snapshot" && spec.kind !== "pause") return false;
    if (spec.kind === "pause" && (spec.observerCommandCount !== 0 || spec.dualCapture))
      return false;
    if (spec.dualCapture !== undefined && typeof spec.dualCapture !== "boolean") return false;
    if (!/^[0-9a-f]{32,128}$/.test(spec.nonce) || !/^%\d+$/.test(spec.runtimePaneId)) return false;
    if (
      !Number.isSafeInteger(spec.maxCaptureBytes) ||
      spec.maxCaptureBytes < 1 ||
      spec.maxCaptureBytes > ATOMIC_CAPTURE_BYTE_HARD_CAP ||
      !Number.isSafeInteger(spec.maxCaptureLines) ||
      spec.maxCaptureLines < 1 ||
      spec.maxCaptureLines > ATOMIC_CAPTURE_LINE_HARD_CAP ||
      !Number.isSafeInteger(spec.maxCursorBytes) ||
      spec.maxCursorBytes < 1 ||
      spec.maxCursorBytes > ATOMIC_CURSOR_BYTE_HARD_CAP ||
      !Number.isSafeInteger(spec.observerCommandCount) ||
      spec.observerCommandCount < 0 ||
      spec.observerCommandCount > 4
    )
      return false;
    this.atomicCollector = {
      spec,
      retired: false,
      settled: false,
      started: false,
      blockOrdinal: -1,
      blockContentCount: 0,
      textEnd: new TextReplyEnd(COLLECTOR_HELD_BYTES),
      captureLines: [],
      ansiCaptureLines: [],
      captureBytes: 0,
      totalLines: 0,
      totalBytes: 0,
      cursorLine: null,
      continueObserved: false,
      pauseObserved: false,
      statusObserved: false,
      observerEmissionObserved: false,
      lastCompletedOrdinal: -1,
      failureReason: null,
    };
    return true;
  }

  retireAtomicPaneSnapshotCollector(
    nonce: string,
    reason: AtomicPaneSnapshotFailureReason = "retired",
  ): boolean {
    const collector = this.atomicCollector;
    if (!collector || collector.spec.nonce !== nonce || collector.settled) return false;
    collector.retired = true;
    collector.settled = true;
    const result: AtomicPaneSnapshotResult = Object.freeze({
      ok: false,
      captureLines: Object.freeze([]),
      ...(collector.spec.dualCapture ? { ansiCaptureLines: Object.freeze([]) } : {}),
      cursorLine: null,
      continueObserved: collector.continueObserved,
      statusObserved: collector.statusObserved,
      observerEmissionObserved: collector.observerEmissionObserved,
      started: collector.started,
      lastCompletedOrdinal: collector.lastCompletedOrdinal,
      captureLineCount: collector.captureLines.length + collector.ansiCaptureLines.length,
      captureByteCount: collector.captureBytes,
      failureReason: collector.failureReason ?? reason,
      ...(collector.spec.kind === "pause" ? { pauseObserved: collector.pauseObserved } : {}),
    });
    // Release payload memory before callbacks can throw or reenter retirement.
    collector.captureLines.length = 0;
    collector.ansiCaptureLines.length = 0;
    collector.cursorLine = null;
    collector.spec.onSettled(result);
    return true;
  }

  /**
   * tmux ends a block with the time, number and flags it began with. A
   * captured row can read like the end of another block; it is a row, not an
   * end. The number alone is no proof: a program can print them all.
   */
  private parse(line: string): ControlEvent {
    const event = parseControlLine(line, this.inReply);
    if (event.kind === "begin") this.currentReplyGuard = line.slice("%begin ".length);
    return this.inReply &&
      (event.kind === "end" || event.kind === "error") &&
      line.slice(line.indexOf(" ") + 1) !== this.currentReplyGuard
      ? { kind: "reply-line", line }
      : event;
  }

  /** Stop a capture at its cap: the rest is dropped as it arrives. */
  private overflowAtomicCollector(
    collector: NonNullable<ControlChannelCore["atomicCollector"]>,
    reason: "capture-byte-cap" | "capture-line-cap",
  ): void {
    collector.failureReason ??= reason;
    this.retireAtomicPaneSnapshotCollector(collector.spec.nonce, reason);
  }

  /** Bytes received so far, of every kind. */
  get receivedBytes(): number {
    return this.received;
  }

  /** Bytes of the retired collector's own reply so far, those it had kept included. */
  get retiredReplyBytes(): number {
    return this.atomicCollector?.retired ? this.atomicCollector.totalBytes : 0;
  }

  /** Caller has validated the separate ordinary command's exact fence reply. */
  releaseRetiredCollector(nonce: string): boolean {
    const collector = this.atomicCollector;
    if (!collector?.retired || collector.spec.nonce !== nonce) return false;
    this.atomicCollector = null;
    this.notifyAtomicDrained(collector, "fence");
    return true;
  }

  private notifyAtomicDrained(
    collector: NonNullable<ControlChannelCore["atomicCollector"]>,
    reason: "complete" | "fence" | "channel-exit",
  ): void {
    try {
      collector.spec.onDrained?.(reason, collector.totalBytes);
    } catch {
      this.failRetiredDrain("snapshot drain callback failed");
    }
  }

  private failRetiredDrain(reason: string): void {
    try {
      this.fail(reason);
    } finally {
      this.handlers.onExit(reason);
    }
  }

  private consumeRetiredSnapshotLine(line: string, row: boolean): boolean {
    const collector = this.atomicCollector;
    if (!collector?.retired) return false;
    const event: ControlEvent = row ? { kind: "reply-line", line } : this.parse(line);
    if (this.inReply && this.currentReplyFlags === 0) {
      if (!collector.started && line === `${ATOMIC_PREFIX}${collector.spec.nonce} start`) {
        collector.started = true;
        collector.blockOrdinal = 0;
      }
      collector.totalBytes += Buffer.byteLength(line, "latin1") + 1;
      // Raw rows may look like %begin, a sentinel, or the fence payload. Only
      // the matching raw terminator changes framing; none can redeem a FIFO slot.
      if (event.kind === "end" || event.kind === "error") {
        this.inReply = false;
        this.currentReplyNum = null;
        this.currentReplyFlags = null;
        this.currentReplyConsumesPending = false;
      }
      return true;
    }
    if (
      event.kind === "begin" &&
      (!Number.isSafeInteger(event.num) || event.num < 0 || ![0, 1].includes(event.flags))
    ) {
      this.failRetiredDrain("invalid retired snapshot opening frame");
      return true;
    }
    if (event.kind === "begin" && event.flags === 0) {
      this.inReply = true;
      this.currentReplyNum = event.num;
      this.currentReplyFlags = 0;
      this.currentReplyConsumesPending = false;
      if (collector.started) collector.blockOrdinal += 1;
      return true;
    }
    if (event.kind === "end" || event.kind === "error") {
      if (
        !this.inReply ||
        event.num !== this.currentReplyNum ||
        event.flags !== this.currentReplyFlags
      ) {
        this.failRetiredDrain("invalid retired snapshot fence framing");
        return true;
      }
    }
    // Ordinary flags=1 responses still own their existing pending FIFO slots.
    return false;
  }

  feed(chunk: string, receivedAtMicros?: number): void {
    if (this.failed) return;
    this.received += chunk.length;
    if (this.droppingOversizedReplyLine) {
      const newline = chunk.indexOf("\n");
      if (this.atomicCollector?.retired && this.currentReplyFlags === 0)
        this.atomicCollector.totalBytes += newline < 0 ? chunk.length : newline + 1;
      if (newline < 0) return;
      chunk = chunk.slice(newline + 1);
      this.droppingOversizedReplyLine = false;
    }
    if (this.buffer.length === 0 && receivedAtMicros !== undefined)
      this.bufferReceivedAtMicros = receivedAtMicros;
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.buffer = this.buffer.slice(nl + 1);
      const lineReceivedAtMicros = this.bufferReceivedAtMicros;
      this.bufferReceivedAtMicros = this.buffer.length > 0 ? (receivedAtMicros ?? null) : null;
      this.handleLine(line, lineReceivedAtMicros);
      if (this.failed) {
        this.buffer = "";
        return;
      }
    }
    const collector = this.atomicCollector;
    if (collector && this.buffer.length > RETIRED_ROW_BYTES) {
      const limit = collector.spec.maxCaptureBytes + 64 * 1024;
      const row = this.inReply && this.currentReplyFlags === 0;
      if (row && (collector.retired || (collector.started && this.buffer.length > limit))) {
        if (!collector.retired) this.overflowAtomicCollector(collector, "capture-byte-cap");
        if (collector.retired) collector.totalBytes += this.buffer.length;
        this.buffer = "";
        this.bufferReceivedAtMicros = null;
        this.droppingOversizedReplyLine = true;
        return;
      }
      if (collector.retired && this.buffer.length > limit) {
        this.buffer = "";
        this.failRetiredDrain("retired snapshot partial line exceeded bounds");
        return;
      }
    }
    const head = this.currentBudget();
    // Protocol terminators may themselves exceed a tiny payload budget and
    // arrive fragmented. Reserve bounded framing space before dropping a line.
    const partialLimit = head
      ? Math.max(head.limits.maxBytes, this.buffer.startsWith("%") ? 1024 : 0)
      : 0;
    if (head && this.buffer.length > partialLimit) {
      head.overflowed = true;
      head.lines.length = 0;
      this.buffer = "";
      this.bufferReceivedAtMicros = null;
      this.droppingOversizedReplyLine = true;
    }
  }

  /** The stream died: settle every pending sink so no caller hangs. */
  fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    if (this.atomicCollector) {
      const collector = this.atomicCollector;
      try {
        this.retireAtomicPaneSnapshotCollector(collector.spec.nonce, "channel-exit");
      } catch {
        // A failed owner cannot prevent sibling requests from settling on exit.
      }
      this.atomicCollector = null;
      try {
        this.notifyAtomicDrained(collector, "channel-exit");
      } catch {
        // Exit notification callbacks may also fail; the pending FIFO still drains.
      }
    }
    for (const sink of this.pending.splice(0)) {
      try {
        if (sink.kind === "promise") sink.reject(new Error(reason));
        else if (sink.kind === "inline" || sink.kind === "bounded")
          sink.onReply({ ok: false, lines: [reason] });
        else if (sink.kind === "native-wrapper" && !sink.state.settled) {
          sink.state.settled = true;
          notifyNativeWrapper(sink.state, {
            ok: false,
            lines: [],
            metadataStatus: sink.state.metadataStatus,
            acknowledgement: sink.state.acknowledgement,
          });
        } else if (sink.kind === "command-list" && !sink.state.settled) {
          sink.state.settled = true;
          sink.state.onReply({ ok: false, lines: [reason] });
        }
      } catch {
        // Keep failure fan-out independent of any one request callback.
      }
    }
  }

  private handleLine(line: string, receivedAtMicros: number | null): void {
    const head = this.inReply && this.currentReplyConsumesPending ? this.pending[0] : undefined;
    if (head?.kind !== "command-list" || !head.state.text || head.index !== head.state.resultIndex)
      return this.handleProtocolLine(line, receivedAtMicros);
    const { end, marker } = head.state.text;
    const text = end.take(line, receivedAtMicros, this.currentReplyGuard, marker);
    for (const row of text.rows) this.addReplyLine(row);
    for (const next of text.ended ?? []) {
      this.handleProtocolLine(next.line, next.at);
      if (this.failed) return;
    }
    if (text.lost) this.failRetiredDrain(TEXT_REPLY_STUCK);
  }

  private addReplyLine(line: string): void {
    const head = this.currentReplyConsumesPending ? this.pending[0] : undefined;
    const budget = this.currentBudget();
    if (budget) {
      if (!budget.overflowed) {
        budget.bytes += line.length + 1;
        if (
          budget.bytes > budget.limits.maxBytes ||
          budget.lines.length >= budget.limits.maxLines
        ) {
          budget.overflowed = true;
          budget.lines.length = 0;
        } else budget.lines.push(line);
      }
    } else if (head?.kind === "promise" || head?.kind === "inline") head.lines.push(line);
    else if (head?.kind === "command-list") {
      if (head.index === head.state.resultIndex) head.state.lines.push(line);
      else if (head.index === 0 && head.state.leadingErrorBytes <= 4096) {
        // A whole command-list parse error occupies only the first slot,
        // even when the selected result is later. Keep bounded diagnostics
        // until its terminator proves whether it was an error.
        head.state.leadingErrorBytes += line.length + 1;
        if (head.state.leadingErrorBytes > 4096 || head.state.leadingErrorLines.length >= 8) {
          head.state.leadingErrorBytes = 4097;
          head.state.leadingErrorLines.length = 0;
        } else head.state.leadingErrorLines.push(line);
      }
    }
  }

  private handleProtocolLine(line: string, receivedAtMicros: number | null): void {
    if (this.consumeAtomicPaneSnapshotLine(line)) return;
    const event = this.parse(line);
    const timing =
      receivedAtMicros !== null && this.nowMicros
        ? Object.freeze({
            receivedAtMicros,
            parsedAtMicros: this.nowMicros(),
          })
        : undefined;
    switch (event.kind) {
      case "begin":
        this.inReply = true;
        this.currentReplyNum = event.num;
        this.currentReplyFlags = event.flags;
        this.currentReplyConsumesPending = this.awaitingGreeting || event.flags !== 0;
        break;
      case "reply-line":
        this.addReplyLine(event.line);
        break;
      case "end":
      case "error": {
        this.inReply = false;
        this.currentReplyNum = null;
        this.currentReplyFlags = null;
        if (!this.currentReplyConsumesPending) {
          this.currentReplyConsumesPending = false;
          break;
        }
        this.currentReplyConsumesPending = false;
        this.awaitingGreeting = false;
        const sink = this.pending.shift();
        if (!sink) break; // unsolicited block (greeting after a race)
        if (sink.kind === "native-wrapper") {
          const state = sink.state;
          if (sink.index === 0 && event.kind === "end") {
            try {
              if (sink.budget.overflowed || sink.budget.lines.length !== 1)
                throw new Error("Invalid acknowledgement bound");
              const { acknowledgement } = decodeNativeOperationReply(
                sink.budget.lines[0]! + "\n",
                state.expected,
              );
              if (acknowledgement.connectionId !== state.expected.connectionId)
                throw new Error("Foreign connection acknowledgement");
              state.onAcknowledgement?.(acknowledgement);
              state.acknowledgement = acknowledgement;
              state.metadataStatus = "valid";
            } catch {
              state.metadataStatus = "invalid";
            }
          }
          if (event.kind === "error") {
            // tmux aborts the remaining children in this parsed command group.
            // Drop only this group's sinks; subsequent queued writes retain theirs.
            while (this.pending[0]?.kind === "native-wrapper" && this.pending[0].state === state)
              this.pending.shift();
          }
          if (!state.settled && (event.kind === "error" || sink.index === state.resultIndex)) {
            state.settled = true;
            notifyNativeWrapper(state, {
              ok: event.kind === "end" && !sink.budget.overflowed,
              lines: sink.index === 0 ? [] : sink.budget.lines,
              metadataStatus: state.metadataStatus,
              acknowledgement: state.acknowledgement,
            });
          }
          break;
        }
        if (sink.kind === "command-list") {
          if (event.kind === "end") sink.state.leadingErrorLines.length = 0;
          if (event.kind === "end" && sink.index < sink.state.firstIndex && sink.state.budget) {
            sink.state.lines.length = 0;
            sink.state.budget.bytes = 0;
          }
          if (event.kind === "error" && sink.index !== sink.state.resultIndex)
            this.discardedErrors += 1;
          if (event.kind === "error") {
            // tmux drops the failed command's remaining group, so those replies never come.
            while (this.pending[0]?.kind === "command-list" && this.pending[0].state === sink.state)
              this.pending.shift();
            if (!sink.state.settled) {
              sink.state.settled = true;
              sink.state.onReply({
                ok: false,
                lines:
                  sink.index > 0 || sink.state.budget || sink.state.resultIndex === 0
                    ? sink.state.lines
                    : sink.state.leadingErrorLines,
              });
            }
          } else if (sink.index === sink.state.resultIndex && !sink.state.settled) {
            sink.state.settled = true;
            sink.state.onReply({
              ok: event.kind === "end" && !sink.state.budget?.overflowed,
              lines: sink.state.lines,
            });
          }
          break;
        }
        if (sink.kind === "discard") {
          if (event.kind === "error") this.discardedErrors++;
          sink.onReply?.({ ok: event.kind === "end", lines: [] });
          break;
        }
        if (sink.kind === "inline") {
          sink.onReply({ ok: event.kind === "end", lines: sink.lines });
          break;
        }
        if (sink.kind === "bounded") {
          sink.onReply({ ok: event.kind === "end" && !sink.overflowed, lines: sink.lines });
          break;
        }
        if (event.kind === "error") {
          sink.reject(new Error(sink.lines.join("\n") || "tmux command failed"));
        } else {
          sink.resolve(sink.lines);
        }
        break;
      }
      case "output":
        this.handlers.onOutput(event.pane, event.data, null, timing);
        break;
      case "extended-output":
        this.handlers.onOutput(event.pane, event.data, event.ageMs, timing);
        break;
      case "exit":
        this.fail(event.reason ?? "control channel exited");
        this.handlers.onExit(event.reason);
        break;
      case "notify":
        this.handlers.onNotify(event.name, event.rest);
        break;
    }
  }

  /**
   * A text capture ends where {@link TextReplyEnd} says; the hook body prints
   * the marker. tmux runs that body in one go and without other hooks. A real
   * error would leave the marker out: the capture then stays open until its
   * drain watch closes the channel.
   */
  private consumeAtomicPaneSnapshotLine(line: string): boolean {
    const collector = this.atomicCollector;
    if (!collector) return false;
    const marker = this.captureEndMarker(collector);
    if (marker === null) return this.consumeCollectorLine(line, false);
    const text = collector.textEnd.take(line, null, this.currentReplyGuard, marker);
    for (const row of text.rows) this.consumeCollectorLine(row, true);
    for (const next of text.ended ?? []) this.consumeCollectorLine(next.line, false);
    if (text.lost) collector.failureReason ??= "sentinel-order";
    return true;
  }

  /** The line that follows a text capture's end, or null outside such a block. */
  private captureEndMarker(
    collector: NonNullable<ControlChannelCore["atomicCollector"]>,
  ): string | null {
    if (!collector.started || collector.spec.kind === "pause") return null;
    if (!this.inReply || this.currentReplyFlags !== 0) return null;
    const { nonce, dualCapture, encodedCapture } = collector.spec;
    // Of a dual capture only the second is text.
    if (dualCapture)
      return collector.blockOrdinal === 3 ? `${ATOMIC_PREFIX}${nonce} ansi-capture-end` : null;
    return collector.blockOrdinal === 1 && !encodedCapture
      ? `${ATOMIC_PREFIX}${nonce} capture-end`
      : null;
  }

  /** `row`: the line is one of the capture's rows, whatever it reads like. */
  private consumeCollectorLine(line: string, row: boolean): boolean {
    const collector = this.atomicCollector;
    if (!collector) return false;
    if (collector.retired) return this.consumeRetiredSnapshotLine(line, row);
    const ownPrefix = `${ATOMIC_PREFIX}${collector.spec.nonce} `;
    if (!row && line.startsWith(ATOMIC_PREFIX) && !line.startsWith(ownPrefix)) {
      collector.failureReason ??= "foreign-sentinel";
      return true;
    }
    const token = line.startsWith(ownPrefix) ? line.slice(ownPrefix.length) : null;
    if (!collector.started) {
      if (token === null) return false;
      if (
        token !== "start" ||
        !this.inReply ||
        this.currentReplyFlags !== 0 ||
        this.currentReplyNum === null ||
        (collector.spec.kind === "pause" &&
          (!Number.isSafeInteger(this.currentReplyNum) || this.currentReplyNum < 0))
      ) {
        collector.failureReason ??= "sentinel-order";
        return true;
      }
      collector.started = true;
      collector.blockOrdinal = 0;
      collector.blockContentCount = 1;
      this.reportAtomicPaneSnapshotProgress(collector);
      return true;
    }
    collector.totalLines += 1;
    collector.totalBytes += Buffer.byteLength(line, "latin1") + 1;
    if (collector.totalLines > collector.spec.maxCaptureLines + 64)
      collector.failureReason ??= "capture-line-cap";
    if (collector.totalBytes > collector.spec.maxCaptureBytes + 64 * 1024)
      collector.failureReason ??= "capture-byte-cap";

    if (collector.spec.kind === "pause") return this.consumeOwnedPauseLine(line, token);

    const shift = collector.spec.dualCapture ? 2 : 0;
    const guard: ControlEvent = row ? { kind: "reply-line", line } : this.parse(line);
    if (guard.kind === "begin") {
      if (guard.flags !== 0 || this.inReply) collector.failureReason ??= "sentinel-order";
      this.inReply = true;
      this.currentReplyNum = guard.num;
      this.currentReplyFlags = guard.flags;
      collector.blockOrdinal += 1;
      collector.blockContentCount = 0;
      return true;
    }
    if (guard.kind === "end" || guard.kind === "error") {
      const guardInvalid =
        !this.inReply ||
        guard.flags !== 0 ||
        this.currentReplyFlags !== 0 ||
        guard.num !== this.currentReplyNum;
      if (guardInvalid) collector.failureReason ??= "sentinel-order";
      if (guard.kind === "error") collector.failureReason ??= "sentinel-order";
      // The ownership compare-and-unset is an if-shell command plus exactly
      // one selected branch command. Both commands retain the control client
      // and therefore each has its own flags=0 guard block.
      const markerBranchOrdinal = 7 + shift + collector.spec.observerCommandCount;
      const statusOrdinal = 8 + shift + collector.spec.observerCommandCount;
      const completeOrdinal = 10 + shift + collector.spec.observerCommandCount;
      const contentRequired = new Set([
        0,
        2,
        3 + shift,
        4 + shift,
        ...(shift ? [4] : []),
        statusOrdinal,
        completeOrdinal,
      ]);
      const contentSilent =
        collector.blockOrdinal !== 1 &&
        !(shift && collector.blockOrdinal === 3) &&
        collector.blockOrdinal !== markerBranchOrdinal &&
        !contentRequired.has(collector.blockOrdinal);
      const markerBranchValid =
        collector.blockOrdinal !== markerBranchOrdinal || collector.blockContentCount <= 1;
      if (
        (contentRequired.has(collector.blockOrdinal) && collector.blockContentCount !== 1) ||
        (contentSilent && collector.blockContentCount !== 0) ||
        !markerBranchValid
      )
        collector.failureReason ??= "sentinel-order";
      if (
        guard.kind === "end" &&
        !guardInvalid &&
        collector.spec.observerCommandCount > 0 &&
        collector.blockOrdinal === 5 + shift + collector.spec.observerCommandCount
      )
        collector.observerEmissionObserved = true;
      if (!guardInvalid && guard.kind === "end") {
        collector.lastCompletedOrdinal = collector.blockOrdinal;
        this.reportAtomicPaneSnapshotProgress(collector);
      }
      this.inReply = false;
      this.currentReplyNum = null;
      this.currentReplyFlags = null;
      if (collector.blockOrdinal === completeOrdinal) {
        const ok =
          collector.failureReason === null &&
          collector.cursorLine !== null &&
          collector.statusObserved;
        this.completeAtomicCollector(collector, ok);
      }
      return true;
    }

    if (
      line === `%continue ${collector.spec.runtimePaneId}` &&
      collector.blockOrdinal === 5 + shift
    ) {
      if (collector.continueObserved) collector.failureReason ??= "duplicate-sentinel";
      collector.continueObserved = true;
      return true;
    }
    if (!this.inReply && (line === "%exit" || line.startsWith("%exit "))) {
      this.retireAtomicPaneSnapshotCollector(collector.spec.nonce, "channel-exit");
      return false;
    }

    if (!this.inReply) {
      collector.failureReason ??= "unexpected-post-line";
      return true;
    }

    const markerBranchOrdinal = 7 + shift + collector.spec.observerCommandCount;
    const statusOrdinal = 8 + shift + collector.spec.observerCommandCount;
    const completeOrdinal = 10 + shift + collector.spec.observerCommandCount;
    collector.blockContentCount += 1;
    if (collector.blockOrdinal === 1 || (shift && collector.blockOrdinal === 3)) {
      collector.captureBytes += Buffer.byteLength(line, "latin1") + 1;
      const tooLong =
        collector.captureLines.length + collector.ansiCaptureLines.length >=
        collector.spec.maxCaptureLines;
      if (tooLong || collector.captureBytes > collector.spec.maxCaptureBytes) {
        this.overflowAtomicCollector(collector, tooLong ? "capture-line-cap" : "capture-byte-cap");
        return true;
      }
      (collector.blockOrdinal === 1 ? collector.captureLines : collector.ansiCaptureLines).push(
        line,
      );
      this.reportAtomicPaneSnapshotProgress(collector);
      return true;
    }
    if (collector.blockOrdinal === 3 + shift) {
      if (collector.cursorLine !== null) collector.failureReason ??= "cursor-cardinality";
      else if (Buffer.byteLength(line, "latin1") > collector.spec.maxCursorBytes)
        collector.failureReason ??= "cursor-byte-cap";
      else collector.cursorLine = line;
      return true;
    }
    const markerRejected = `marker-rejected`;
    if (collector.blockOrdinal === markerBranchOrdinal) {
      collector.failureReason ??= token === markerRejected ? "marker-rejected" : "sentinel-order";
      return true;
    }
    const expectedToken =
      collector.blockOrdinal === 2
        ? "capture-end"
        : shift && collector.blockOrdinal === 4
          ? "ansi-capture-end"
          : collector.blockOrdinal === 4 + shift
            ? "cursor-end"
            : collector.blockOrdinal === statusOrdinal
              ? "status-ok"
              : collector.blockOrdinal === completeOrdinal
                ? "complete"
                : null;
    if (expectedToken === null || token !== expectedToken)
      collector.failureReason ??= token === "start" ? "duplicate-sentinel" : "sentinel-order";
    if (collector.blockOrdinal === statusOrdinal && token === "status-ok") {
      if (collector.statusObserved) collector.failureReason ??= "duplicate-sentinel";
      collector.statusObserved = true;
    }
    return true;
  }

  private completeAtomicCollector(
    collector: NonNullable<ControlChannelCore["atomicCollector"]>,
    ok: boolean,
  ): void {
    if (!ok) {
      this.retireAtomicPaneSnapshotCollector(
        collector.spec.nonce,
        collector.failureReason ?? "sentinel-order",
      );
      return;
    }
    const result: AtomicPaneSnapshotResult = Object.freeze({
      ok: true,
      captureLines: Object.freeze([...collector.captureLines]),
      ...(collector.spec.dualCapture
        ? { ansiCaptureLines: Object.freeze([...collector.ansiCaptureLines]) }
        : {}),
      cursorLine: collector.cursorLine,
      continueObserved: collector.continueObserved,
      statusObserved: collector.statusObserved,
      observerEmissionObserved: collector.observerEmissionObserved,
      started: collector.started,
      lastCompletedOrdinal: collector.lastCompletedOrdinal,
      captureLineCount: collector.captureLines.length + collector.ansiCaptureLines.length,
      captureByteCount: collector.captureBytes,
      failureReason: null,
      ...(collector.spec.kind === "pause" ? { pauseObserved: collector.pauseObserved } : {}),
    });
    // Settlement cannot admit another collector before terminal framing drains.
    collector.settled = true;
    try {
      collector.spec.onSettled(result);
    } catch {
      this.failRetiredDrain("snapshot settlement callback failed");
      return;
    }
    if (this.atomicCollector === collector) {
      this.atomicCollector = null;
      this.notifyAtomicDrained(collector, "complete");
    }
  }

  private consumeOwnedPauseLine(line: string, token: string | null): boolean {
    const collector = this.atomicCollector!;
    const guard = this.parse(line);
    if (guard.kind === "begin") {
      if (guard.flags !== 0 || this.inReply || !Number.isSafeInteger(guard.num) || guard.num < 0)
        collector.failureReason ??= "sentinel-order";
      this.inReply = true;
      this.currentReplyNum = guard.num;
      this.currentReplyFlags = guard.flags;
      collector.blockOrdinal += 1;
      collector.blockContentCount = 0;
      return true;
    }
    if (guard.kind === "end" || guard.kind === "error") {
      const valid =
        this.inReply &&
        guard.kind === "end" &&
        guard.flags === 0 &&
        this.currentReplyFlags === 0 &&
        guard.num === this.currentReplyNum;
      if (
        !valid ||
        (collector.blockOrdinal === 1
          ? collector.blockContentCount > 1
          : collector.blockContentCount !== 1)
      )
        collector.failureReason ??= "sentinel-order";
      if (valid) collector.lastCompletedOrdinal = collector.blockOrdinal;
      this.inReply = false;
      this.currentReplyNum = null;
      this.currentReplyFlags = null;
      this.currentReplyConsumesPending = false;
      if (collector.blockOrdinal === 2)
        this.completeAtomicCollector(
          collector,
          collector.failureReason === null && collector.statusObserved,
        );
      return true;
    }
    if (!this.inReply && (line === "%exit" || line.startsWith("%exit "))) {
      this.retireAtomicPaneSnapshotCollector(collector.spec.nonce, "channel-exit");
      return false;
    }
    if (!this.inReply) {
      collector.failureReason ??= "unexpected-post-line";
      return true;
    }
    collector.blockContentCount += 1;
    if (collector.blockOrdinal === 1 && line === `%pause ${collector.spec.runtimePaneId}`) {
      if (collector.pauseObserved) collector.failureReason ??= "duplicate-sentinel";
      collector.pauseObserved = true;
    } else if (collector.blockOrdinal === 2 && token === "complete") {
      if (collector.statusObserved) collector.failureReason ??= "duplicate-sentinel";
      collector.statusObserved = true;
    } else collector.failureReason ??= "sentinel-order";
    return true;
  }

  private reportAtomicPaneSnapshotProgress(
    collector: NonNullable<ControlChannelCore["atomicCollector"]>,
  ): void {
    if (collector.failureReason !== null) return;
    collector.spec.onProgress?.(
      Object.freeze({
        started: collector.started,
        lastCompletedOrdinal: collector.lastCompletedOrdinal,
        captureLineCount: Math.min(
          collector.captureLines.length + collector.ansiCaptureLines.length,
          ATOMIC_CAPTURE_LINE_HARD_CAP,
        ),
        captureByteCount: Math.min(collector.captureBytes, ATOMIC_CAPTURE_BYTE_HARD_CAP),
        continueObserved: collector.continueObserved,
        statusObserved: collector.statusObserved,
        observerEmissionObserved: collector.observerEmissionObserved,
      }),
    );
  }
}

export interface MirrorControlChannelOptions {
  nativeViewer?: NativeViewerControlOptions;
  nativeViewerReady?: {
    get(): NativeViewerControlOptions | undefined;
    subscribe(listener: () => void): () => void;
  };
  /** Resolve through the owning daemon's generation fence before each spawn. */
  resolveSocketPath?: () => string;
  nativeServerIdentity?: NativeTmuxServerIdentity;
  session: string;
  handlers: MirrorChannelHandlers;
  /** `tmux -L <name>` — isolated servers in tests; omit for the default. */
  socketName?: string;
  /** `tmux -S <path>` — an explicit socket authority (wins over socketName). */
  socketPath?: string;
  /** Absolute tmux executable; defaults to the one that the daemon would use. */
  executable?: string;
  /** `tmux -f <file>` (server config, only honored when the server is born
   *  from this attach) — tests pass /dev/null. */
  configFile?: string;
  /** `attach -f pause-after=<s>` — the verified flow-control policy. */
  pauseAfterSeconds?: number;
  /** Qualification-only clock. Omitted in production's zero-observer path. */
  nowMicros?: () => number;
  /** Ask tmux to acknowledge kitty graphics commands (patched tmux; stock ignores it). */
  kittyGraphics?: boolean;
  /** Raise the server's global history-limit to at least this many lines. */
  minimumHistoryLimit?: number;
}

/**
 * Server-wide, idempotent: `-q` keeps a stock tmux (no such option) quiet.
 * Images reach this control client either way; the option only lets programs
 * detect support, and the environment tells new panes' programs that this
 * server's renderer shows placeholder images.
 */
export const KITTY_GRAPHICS_SETUP = [
  "set-option -gq kitty-graphics on",
  "set-environment -g TMUX_IDE_GRAPHICS kitty",
] as const;

/**
 * #861, owner decision of 30 Nov 2026: new panes keep 10,000 lines of history
 * instead of tmux's default 2,000, the daemon's per-pane cap
 * (DAEMON_HISTORY_ROW_CAP). The limit is server-wide and only raised, so a
 * larger one the user set stays, and panes that already exist keep the limit
 * they were created with.
 */
export const MINIMUM_HISTORY_LIMIT = 10_000;

/** The set-option that raises a global history-limit read as `current`, or null. */
export function historyLimitRaise(current: string | undefined, minimum: number): string | null {
  if (!Number.isSafeInteger(minimum) || minimum <= 0) throw new RangeError("Invalid history limit");
  const text = current?.trim() ?? "";
  if (!/^\d+$/u.test(text) || Number(text) >= minimum) return null;
  return `set-option -g history-limit ${minimum}`;
}

const serverArgs = (
  options: Pick<MirrorControlChannelOptions, "socketName" | "socketPath">,
): string[] =>
  options.socketPath
    ? ["-S", options.socketPath]
    : options.socketName
      ? ["-L", options.socketName]
      : [];

/** Finding a session's id, before the attach. */
const ID_LOOKUP_TIMEOUT_MS = 5_000;

export function mirrorControlAttachArgs(
  options: Pick<
    MirrorControlChannelOptions,
    "session" | "socketName" | "socketPath" | "configFile" | "nativeServerIdentity"
  >,
  pauseAfterSeconds = DEFAULT_PAUSE_AFTER_SECONDS,
  target: ExactTarget = exactName(options.session),
): string[] {
  const attach = [
    "attach",
    "-t",
    target,
    "-f",
    `ignore-size,pause-after=${pauseAfterSeconds},active-pane`,
  ];
  const expected = options.nativeServerIdentity;
  if (
    expected &&
    (!/^[1-9][0-9]*$/u.test(expected.pid) || !/^[1-9][0-9]*$/u.test(expected.startTime))
  )
    throw new Error("Invalid expected native server identity");
  return [
    ...serverArgs(options),
    ...(options.configFile ? ["-f", options.configFile] : []),
    // `attach` starts a server where none answers.
    "-N",
    // Not left to the empty TMUX below, which tmux happens to take for UTF-8.
    "-u",
    "-C",
    ...(expected
      ? [
          "if-shell",
          "-F",
          `#{&&:#{==:#{pid},${expected.pid}},#{==:#{start_time},${expected.startTime}}}`,
          attach.map(shellEscape).join(" "),
          "display-message -p 'tmux-server-generation-refused'",
        ]
      : attach),
  ];
}

/** Spike-verified default: bounds a stalled reader's server-side buffering
 *  without pausing during ordinary render hitches. */
export const DEFAULT_PAUSE_AFTER_SECONDS = 2;

export class MirrorControlChannel implements MirrorChannelIo {
  private proc: ChildProcess | null = null;
  private lookup: AbortController | null = null;
  private readonly core: ControlChannelCore;
  private readonly opts: MirrorControlChannelOptions;
  private readonly silence: SilenceGuard;
  private exited = false;
  private viewerIdentity: NativeJournalIdentity | null = null;
  private viewerRetired = false;
  private viewerPending = 0;
  private verifiedAttach = false;
  private guardedStart: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private atomicCollectorOwner: {
    nonce: string;
    timer: ReturnType<typeof setTimeout> | null;
    request: "capture" | "pause";
    cancelDrain: (() => void) | null;
    retiring: boolean;
    completed: boolean;
  } | null = null;

  constructor(opts: MirrorControlChannelOptions) {
    this.opts = opts;
    this.core = new ControlChannelCore(
      {
        ...opts.handlers,
        onOutput: (...args) => {
          if (!opts.nativeServerIdentity || this.verifiedAttach) opts.handlers.onOutput(...args);
        },
        onNotify: (name, rest) => {
          if (opts.nativeServerIdentity && name === "session-changed") {
            this.verifiedAttach = true;
            this.guardedStart?.resolve();
          }
          if (!opts.nativeServerIdentity || this.verifiedAttach) opts.handlers.onNotify(name, rest);
        },
        onExit: (reason) => {
          try {
            this.noteExit(reason);
          } finally {
            void this.dispose();
          }
        },
      },
      opts.nowMicros,
    );
    this.silence = new SilenceGuard({
      session: opts.session,
      receivedBytes: () => this.core.receivedBytes,
      unanswered: () => this.core.pendingCount,
      ask: (answered) => this.send("display-message -p ''", answered),
    });
  }

  private write(stdin: Writable, text: string): void {
    stdin.write(text);
    this.silence.commandWritten();
  }

  start(): Promise<void> {
    if (this.proc || this.exited || this.lookup)
      return Promise.reject(new Error("Control channel cannot restart"));
    try {
      const socketPath = this.opts.resolveSocketPath?.();
      if (this.opts.resolveSocketPath && !socketPath)
        throw new Error("Tmux socket authority is unavailable");
      const options = socketPath ? { ...this.opts, socketPath } : this.opts;
      if (!needsId(options.session)) return this.attach(options);
      // Only tmux can say the id, so this one name costs a client of its own.
      const lookup = (this.lookup = new AbortController());
      const run = (args: string[]) =>
        boundedTmuxRead(
          this.opts.executable ?? resolveTmuxExecutable(),
          [...serverArgs(options), ...args],
          {
            env: { ...process.env, TMUX: "" },
            signal: lookup.signal,
            timeoutMs: ID_LOOKUP_TIMEOUT_MS,
          },
        );
      return exactTargetAsync(run, options.session).then((target) => {
        if (this.exited || lookup.signal.aborted)
          throw new Error("Control channel ended before it attached");
        return this.attach(options, target);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private attach(options: MirrorControlChannelOptions, target?: ExactTarget): Promise<void> {
    const pauseAfter = this.opts.pauseAfterSeconds ?? DEFAULT_PAUSE_AFTER_SECONDS;
    const args = mirrorControlAttachArgs(options, pauseAfter, target);
    const executable = this.opts.executable ?? resolveTmuxExecutable();
    const proc = spawn(executable, tmuxArguments(args), {
      stdio: ["pipe", "pipe", "pipe"],
      env: withBundledTmuxResources(executable, { ...process.env, TMUX: "" }),
    });
    this.proc = proc;
    // A control client whose session is killed exits while we may still be
    // writing to it, and a pipe error on a child stream arrives ASYNCHRONOUSLY
    // as an 'error' event — no try/catch around `write()` can catch it, and an
    // unhandled one takes the whole daemon down. Process exit is the only
    // authority on channel death (it fails every pending sink below), so pipe
    // errors are inert here by design.
    proc.stdin?.on("error", () => {});
    proc.stdout!.on("error", () => {});
    proc.stderr?.on("error", () => {});
    proc.stdout!.setEncoding("latin1");
    proc.stdout!.on("data", (chunk: string) => this.core.feed(chunk, this.opts.nowMicros?.()));
    proc.on("exit", () => {
      this.core.fail("control channel exited");
      this.noteExit(null);
    });
    // tmux opens with an unsolicited %begin/%end greeting block; a queued
    // resolver makes start() settle when the protocol is actually live.
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (error?: Error) => {
        if (timer) clearTimeout(timer);
        this.guardedStart = null;
        if (error) reject(error);
        else resolve();
      };
      if (this.opts.nativeServerIdentity) {
        this.guardedStart = { resolve: () => settle(), reject: (error) => settle(error) };
        timer = setTimeout(() => {
          settle(new Error("Tmux generation-guarded attach timed out"));
          void this.dispose();
        }, 5_000);
        timer.unref?.();
      }
      // The outer if-shell greeting precedes its attach branch. Only native
      // session-changed proves that the guarded attach actually succeeded.
      this.core.push({
        kind: "promise",
        resolve: () => {
          if (!this.opts.nativeServerIdentity) settle();
        },
        reject: (error) => settle(error),
        lines: [],
      });
      proc.on("error", (err) => {
        this.core.fail(String(err));
        reject(err);
      });
    }).then(() => {
      // One command per send: tmux answers a `;` list with one block per command.
      if (this.opts.kittyGraphics) for (const command of KITTY_GRAPHICS_SETUP) this.send(command);
      const minimumHistoryLimit = this.opts.minimumHistoryLimit;
      if (minimumHistoryLimit)
        this.commandInline("show-options -gv history-limit", (reply) => {
          const raise = reply.ok ? historyLimitRaise(reply.lines[0], minimumHistoryLimit) : null;
          if (raise) this.send(raise);
        });
      return this.initializeNativeViewer();
    });
  }

  get nativeViewerIdentity(): NativeJournalIdentity | null {
    return this.viewerIdentity ? { ...this.viewerIdentity } : null;
  }
  private viewerReadyUnsubscribe: (() => void) | null = null;
  private viewerHandshakeStarted = false;
  private viewerReadySubscribing = false;
  private viewerConfig: NativeViewerControlOptions | undefined;
  private unsubscribeNativeViewerReady(): void {
    const unsubscribe = this.viewerReadyUnsubscribe;
    this.viewerReadyUnsubscribe = null;
    try {
      unsubscribe?.();
    } catch {
      /* optional metadata only */
    }
  }
  private retireNativeViewer(): void {
    this.unsubscribeNativeViewerReady();
    this.viewerIdentity = null;
    if (this.viewerRetired) return;
    this.viewerRetired = true;
    try {
      (this.viewerConfig ?? this.opts.nativeViewer)?.onRetired();
    } catch {
      /* optional metadata only */
    }
  }
  private initializeNativeViewer(): Promise<void> {
    if (this.exited || this.viewerRetired || this.viewerHandshakeStarted) return Promise.resolve();
    let config: NativeViewerControlOptions | undefined;
    try {
      config = this.opts.nativeViewer ?? this.opts.nativeViewerReady?.get();
    } catch {
      this.retireNativeViewer();
      return Promise.resolve();
    }
    if (!config) {
      if (
        !this.viewerReadyUnsubscribe &&
        !this.viewerReadySubscribing &&
        this.opts.nativeViewerReady
      ) {
        this.viewerReadySubscribing = true;
        try {
          const unsubscribe = this.opts.nativeViewerReady.subscribe(() => {
            void this.initializeNativeViewer();
          });
          this.viewerReadyUnsubscribe = unsubscribe;
          // A provider may synchronously notify or retire during subscription.
          if (this.viewerHandshakeStarted || this.viewerRetired || this.exited)
            this.unsubscribeNativeViewerReady();
        } catch {
          this.retireNativeViewer();
        } finally {
          this.viewerReadySubscribing = false;
        }
      }
      return Promise.resolve();
    }
    this.viewerHandshakeStarted = true;
    this.viewerConfig = config;
    this.unsubscribeNativeViewerReady();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (identity: NativeJournalIdentity | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (
            !identity ||
            this.exited ||
            this.viewerRetired ||
            !config.onIdentity({ ...identity }) ||
            this.exited ||
            this.viewerRetired
          )
            this.retireNativeViewer();
          else this.viewerIdentity = identity;
        } catch {
          this.retireNativeViewer();
        }
        resolve();
      };
      const timer = setTimeout(() => finish(null), 1000);
      timer.unref?.();
      this.commandBoundedInline("tmux-ide-events -i", { maxBytes: 1024, maxLines: 1 }, (reply) => {
        try {
          if (!reply.ok || reply.lines.length !== 1) return finish(null);
          const identity = NativeJournalIdentitySchemaZ.parse(JSON.parse(reply.lines[0]!));
          finish(identity.serverEpoch === config.serverEpoch ? identity : null);
        } catch {
          finish(null);
        }
      });
    });
  }
  /** false means no write occurred. Once accepted, never fall back or replay on failure. */
  commandNativeViewerInline(
    request: NativeViewerControlRequest,
    onReply: (reply: NativeViewerControlReply) => void,
  ): boolean {
    const identity = this.viewerIdentity,
      proc = this.proc;
    if (
      !identity ||
      this.viewerRetired ||
      !proc?.stdin?.writable ||
      this.viewerPending >= 64 ||
      this.core.pendingCount + request.commands.length + 1 > 4096
    )
      return false;
    let command: string;
    try {
      if (
        request.commands.some(
          (argv) =>
            !NATIVE_VIEWER_PRIMITIVES.has(argv[0]!) ||
            (argv[0] === "display-message" && argv.slice(1).some((arg) => /^-[^-]*I/.test(arg))),
        )
      )
        return false;
      command = nativeOperationWrapperArgs(
        request.operationId,
        request.commands,
        identity.serverEpoch,
        { paneId: request.paneId, paneBirthId: request.paneBirthId },
      )
        .map(shellEscape)
        .join(" ");
    } catch {
      return false;
    }
    if (
      !this.core.pushNativeWrapper(
        { ...identity, operationId: request.operationId },
        request,
        (reply) => {
          this.viewerPending--;
          onReply(reply);
        },
      )
    )
      return false;
    this.viewerPending++;
    try {
      this.write(proc.stdin!, command + "\n");
    } catch {
      this.core.fail("Native viewer write failed");
      this.retireNativeViewer();
    }
    return true;
  }

  request(cmd: string): Promise<string[]> {
    const proc = this.proc;
    if (!proc?.stdin?.writable) return Promise.reject(new Error("control channel not running"));
    return new Promise((resolve, reject) => {
      this.core.push({ kind: "promise", resolve, reject, lines: [] });
      this.write(proc.stdin!, `${cmd}\n`);
    });
  }

  commandInline(cmd: string, onReply: (reply: ControlReply) => void): void {
    const proc = this.proc;
    if (!proc?.stdin?.writable) {
      onReply({ ok: false, lines: ["control channel not running"] });
      return;
    }
    this.core.push({ kind: "inline", onReply, lines: [] });
    this.write(proc.stdin!, `${cmd}\n`);
  }

  commandBoundedInline(
    cmd: string,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
  ): void {
    const proc = this.proc;
    if (!proc?.stdin?.writable || !this.core.pushBounded(limits, onReply)) {
      onReply({ ok: false, lines: [] });
      return;
    }
    this.write(proc.stdin!, `${cmd}\n`);
  }

  commandListInline(
    cmd: string,
    replyCount: number,
    resultIndex: number,
    onReply: (reply: ControlReply) => void,
  ): void {
    const proc = this.proc;
    if (!proc?.stdin?.writable) {
      onReply({ ok: false, lines: ["control channel not running"] });
      return;
    }
    if (replyCount < 1 || resultIndex < 0 || resultIndex >= replyCount) {
      onReply({ ok: false, lines: ["invalid control command-list reply selection"] });
      return;
    }
    this.core.pushCommandList(replyCount, resultIndex, onReply);
    this.write(proc.stdin!, `${cmd}\n`);
  }

  commandListBoundedInline(
    cmd: string,
    count: number,
    index: number,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
    firstIndex = index,
  ): void {
    const proc = this.proc;
    if (
      !proc?.stdin?.writable ||
      !this.core.pushBoundedCommandList(count, index, limits, onReply, firstIndex)
    ) {
      onReply({ ok: false, lines: [] });
      return;
    }
    this.write(proc.stdin!, `${cmd}\n`);
  }

  commandListTextInline(
    cmd: string,
    count: number,
    index: number,
    limits: ControlReplyLimits,
    onReply: (reply: ControlReply) => void,
    firstIndex = index,
  ): void {
    const proc = this.proc;
    const text = {
      marker: `tmux-ide-text-reply-end-v1:${randomBytes(24).toString("hex")}`,
      end: new TextReplyEnd(limits.maxBytes),
    };
    let endWatch = () => {};
    const settle = (reply: ControlReply) => {
      endWatch();
      onReply(reply);
    };
    if (
      !proc?.stdin?.writable ||
      !this.core.pushBoundedCommandList(count, index, limits, settle, firstIndex, text)
    ) {
      onReply({ ok: false, lines: [] });
      return;
    }
    endWatch = watchTextReplyEnd({
      session: this.opts.session,
      end: text.end,
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return () => clearTimeout(timer);
      },
      onStuck: () => {
        try {
          this.core.fail(TEXT_REPLY_STUCK);
          this.noteExit(TEXT_REPLY_STUCK);
        } finally {
          void this.dispose();
        }
      },
    });
    // A command of its own: tmux drops the rest of a list that fails.
    this.write(proc.stdin!, `${cmd}\ndisplay-message -p -l ${text.marker}\n`);
  }

  armAtomicPaneSnapshotCollector(spec: AtomicPaneSnapshotCollector, timeoutMs: number): boolean {
    if (this.exited || !this.proc?.stdin?.writable) return false;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000) return false;
    const owner = {
      nonce: spec.nonce,
      timer: null as ReturnType<typeof setTimeout> | null,
      request: spec.kind === "pause" ? ("pause" as const) : ("capture" as const),
      cancelDrain: null as (() => void) | null,
      retiring: false,
      completed: false,
    };
    const clear = () => {
      if (owner.timer) clearTimeout(owner.timer);
      owner.cancelDrain?.();
      owner.timer = owner.cancelDrain = null;
      if (this.atomicCollectorOwner === owner) this.atomicCollectorOwner = null;
    };
    const wrapped = {
      ...spec,
      onSettled: (result: AtomicPaneSnapshotResult): void => {
        if (owner.timer) clearTimeout(owner.timer);
        owner.timer = null;
        owner.completed = result.ok;
        if (!result.ok && result.failureReason !== "channel-exit" && !owner.retiring) {
          this.beginCollectorDrain(spec.nonce, result.failureReason ?? "retired", () =>
            spec.onSettled(result),
          );
          return;
        }
        spec.onSettled(result);
      },
      onDrained: (reason: "complete" | "fence" | "channel-exit", replyBytes: number): void => {
        clear();
        spec.onDrained?.(reason, replyBytes);
      },
    };
    if (!this.core.armAtomicPaneSnapshotCollector(wrapped)) return false;
    this.atomicCollectorOwner = owner;
    owner.timer = setTimeout(
      () => this.retireAtomicPaneSnapshotCollector(spec.nonce, "timeout"),
      timeoutMs,
    );
    owner.timer.unref?.();
    return true;
  }

  retireAtomicPaneSnapshotCollector(
    nonce: string,
    reason: AtomicPaneSnapshotFailureReason = "retired",
  ): void {
    this.beginCollectorDrain(nonce, reason);
  }

  private beginCollectorDrain(
    nonce: string,
    reason: AtomicPaneSnapshotFailureReason,
    settle?: () => void,
  ): void {
    const owner = this.atomicCollectorOwner;
    if (!owner || owner.nonce !== nonce || owner.retiring || owner.completed) return;
    owner.retiring = true;
    if (owner.timer) clearTimeout(owner.timer);
    owner.timer = null;
    const abort = (message: string) => {
      if (this.atomicCollectorOwner !== owner) return;
      try {
        this.core.fail(message);
        this.noteExit(message);
      } finally {
        void this.dispose();
      }
    };
    // Establish drain ownership before onSettled can reenter and try another arm.
    owner.cancelDrain = watchDrain({
      session: this.opts.session,
      request: owner.request,
      channelBytes: () => this.core.receivedBytes,
      replyBytes: () => this.core.retiredReplyBytes,
      schedule: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return () => clearTimeout(timer);
      },
      onStuck: () => abort("retired snapshot drain timed out"),
    });
    try {
      this.core.retireAtomicPaneSnapshotCollector(nonce, reason);
      // Natural failed completion already settled the core tombstone. Retire
      // application ownership before queuing a fence behind dispatched work.
      settle?.();
    } catch {
      abort("retired snapshot settlement callback failed");
      return;
    }
    if (this.atomicCollectorOwner !== owner) return;
    const fence = `tmux-ide-collector-drain-v1:${randomBytes(24).toString("hex")}`;
    this.commandBoundedInline(
      `display-message -p -l ${fence}`,
      { maxBytes: 256, maxLines: 1 },
      (reply) => {
        if (this.atomicCollectorOwner !== owner) return;
        if (!reply.ok || reply.lines.length !== 1 || reply.lines[0] !== fence) {
          abort("invalid retired snapshot drain fence");
          return;
        }
        if (!this.core.releaseRetiredCollector(nonce)) abort("retired snapshot owner changed");
      },
    );
  }

  send(cmd: string, onReply?: (reply: ControlReply) => void): void {
    const proc = this.proc;
    if (!proc?.stdin?.writable) return;
    this.core.push({ kind: "discard", ...(onReply ? { onReply } : {}) });
    this.write(proc.stdin!, `${cmd}\n`);
  }

  receivedBytes(): number {
    return this.core.receivedBytes;
  }

  get inputErrorCount(): number {
    return this.core.inputErrorCount;
  }

  get pendingCount(): number {
    return this.core.pendingCount;
  }

  /**
   * Detach-before-kill hygiene: resume a stalled reader (the server must be
   * able to flush), ask tmux to detach us, and drain until the process exits;
   * signals are a fallback, never the first move (wedged-server hazard).
   */
  async dispose(): Promise<void> {
    this.silence.stop();
    this.lookup?.abort();
    this.retireNativeViewer();
    const collectorOwner = this.atomicCollectorOwner;
    if (collectorOwner?.timer) clearTimeout(collectorOwner.timer);
    collectorOwner?.cancelDrain?.();
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.stdout?.resume();
    } catch {
      // already gone
    }
    try {
      proc.stdin?.write("detach-client\n");
    } catch {
      // already gone
    }
    if (await waitForExit(proc, 750)) return;
    try {
      proc.kill();
    } catch {
      // already gone
    }
    if (await waitForExit(proc, 500)) return;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    await waitForExit(proc, 250);
  }

  private noteExit(reason: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.silence.stop();
    this.retireNativeViewer();
    this.guardedStart?.reject(new Error(reason ?? "Control channel exited before guarded attach"));
    this.opts.handlers.onExit(reason);
  }
}

function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    proc.once("exit", onExit);
  });
}
