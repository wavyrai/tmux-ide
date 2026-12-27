import type { ChatPaneBadge, WindowLinkTopology } from "@tmux-ide/contracts";
import type { NativeGridCapture, NativeHistoryPiece } from "./native-grid-capture.ts";
import type { MirrorStreamCut } from "./stream-cut.ts";
/**
 * Public event contract of the daemon MirrorService (m43 card 1).
 *
 * Everything a consumer receives speaks SEMANTIC identity only — runtime tmux
 * addresses (`%N`, `@N`, `$N`) never cross this boundary. Pane content arrives
 * as a typed event stream a renderer can apply verbatim to a VT emulator:
 *
 *   reset → seed → cursor → [held deltas] → live deltas…
 *
 * The seed batch is emitted ATOMICALLY (one synchronous callback sequence) so
 * a consumer can apply it as a single paint: `reset` replaces emulator state
 * (tmux is a painter, not a stream — never composite two captures), `seed`
 * carries one capture from one instant, and `cursor` installs that capture's
 * cursor and mode metadata. Strictly post-capture output then replays once;
 * installing older cursor/mode metadata after those bytes would overwrite their
 * effects. Everything after the held tail is a live delta.
 */

/** Modes observed at the native capture seam; omitted fields stay unknown. */
export interface MirrorObservedTerminalModes {
  /** Authoritative tmux pane option; absent when the capture cannot resolve it. */
  readonly scrollOnClear?: boolean;
  readonly alternateScreen?: boolean;
  readonly applicationCursor?: boolean;
  readonly applicationKeypad?: boolean;
  readonly insert?: boolean;
  readonly cursorVisible?: boolean;
  readonly bracketedPaste?: boolean;
  readonly mouseProtocol?: "none" | "vt200" | "drag" | "any";
  readonly mouseSgr?: boolean;
  readonly mouseUtf8?: boolean;
  /** Zero-based inclusive margins, coupled with DECOM to keep cursor addressing coherent. */
  readonly scrolling?: { readonly top: number; readonly bottom: number; readonly origin: boolean };
}

/** One pane-scoped stream event. `seed`/`delta` bytes are raw VT output. */
export type MirrorPaneEvent =
  | {
      /** Discard emulator state and resize to `cols`x`rows` before the seed. */
      type: "reset";
      cols: number;
      rows: number;
    }
  | {
      /** Screen + history bytes captured at ONE instant (`capture-pane -e -J`). */
      type: "seed";
      /** Only requested by the canonical parser owner. */
      native?: NativeGridCapture;
      /** Mixed-format recovery: canonical owner waits for its own fresh seed. */
      requiresNativeRecapture?: boolean;
      data: Uint8Array;
    }
  | {
      /** Native cursor truth; x may equal cols to represent wrap pending. */
      type: "cursor";
      /** Native pane retention limit, when supplied by the capture probe. */
      historyLimit?: number;
      /** Actual retained rows; resize reflow may exceed the configured limit. */
      historySize?: number;
      /**
       * The capture asked for only this many of the newest history rows, as
       * all of them were too large; tmux may hold more.
       */
      historyRows?: number;
      /** Observed DECAWM state at the cursor probe seam, when supplied. */
      wraparound?: boolean;
      observedModes?: MirrorObservedTerminalModes;
      x: number;
      y: number;
    }
  | {
      /** Live output bytes, strictly after the seed instant. */
      type: "delta";
      data: Uint8Array;
    }
  | {
      /** Delivery state changed. `backpressure` mirrors tmux `%pause`;
       *  `requested` is a subscriber's own freeze. A `resumed` flow event follows
       *  the fresh atomic seed batch and its held output. */
      type: "flow";
      state: "paused" | "resumed";
      reason: "backpressure" | "requested";
    }
  | {
      /**
       * #873: the answer to this subscriber's own `requestNativeHistory`, in
       * stream order: every delta before it was read before tmux read the
       * piece, every delta after it later. Null when the read failed or output
       * crossed it; the requester may ask again.
       */
      type: "history";
      piece: NativeHistoryPiece | null;
    }
  | {
      /**
       * The answer to this subscriber's own `requestStreamCut`, in stream
       * order: tmux's state with every delta before it applied and none after
       * it. Null when the state could not be read or placed.
       */
      type: "cut";
      cut: MirrorStreamCut | null;
      /** tmux did not give it, or it is larger than a capture may be. */
      failed?: true;
      /** This pane cannot be read without a pause now: do not ask again, reseed. */
      unavailable?: true;
    }
  | {
      /** Native recovery exhausted its bounds; this is not evidence of pane deletion. */
      type: "fault";
      reason: "native-recovery-failed";
      /**
       * Present only when the pane's recoveries failed in a row and this one
       * was refused without asking tmux (#869, #872): how long until the pane
       * is asked again, and why its last real try failed.
       */
      hold?: MirrorPaneHold;
    }
  | {
      /** The pane is gone from tmux truth (a successful list-panes reply that
       *  omits it — probe FAILURE never reads as absence). Terminal event. */
      type: "closed";
    };

/** Why a held pane's last real recovery failed: its capture was over the size cap, or anything else. */
export type MirrorPaneHoldWhy = "too-large" | "failed";

export interface MirrorPaneHold {
  /** Whole milliseconds until a new recovery asks tmux again; at least 1. */
  readonly retryInMs: number;
  readonly why: MirrorPaneHoldWhy;
}

/** One visible pane rectangle inside a layout event, in window cells. */
export interface MirrorLayoutPane {
  browserIcon?: string | null;
  /** #718: a terminal browser with native controls, a plain one, or null. */
  browserKind?: "native" | "plain" | null;
  /** A live Markdown reader pane; the path is daemon-only and never framed. */
  reader?: { name: string; path: string } | null;
  /** #892: a live chat pane's badge: which chat it shows and its harness. */
  chat?: ChatPaneBadge | null;
  /** Null while the pane's semantic identity join is still unverified. */
  semanticPaneId: string | null;
  /** Daemon-authored presentation; clients never infer this from terminal bytes. */
  displayName: string | null;
  displayNameSource: "manual" | "agent" | "process" | "title" | "generated" | null;
  left: number;
  top: number;
  width: number;
  height: number;
  active: boolean;
}

/**
 * A window layout push (`%layout-change` / `%window-pane-changed`), joined to
 * semantic identity daemon-side and emitted in channel order — always ahead
 * of any output the server produced after the layout was applied.
 */
export interface MirrorLayoutEvent {
  type: "layout";
  session: string;
  /** Durable `@tmux_ide_window_id` stamp; null while the window join is
   *  unverified (stamp-back pending or failed). */
  semanticWindowId: string | null;
  windowName: string | null;
  /** The window is its session's current window. */
  currentWindow: boolean;
  cols: number;
  rows: number;
  zoomed: boolean;
  /** Where tmux reserves its pane-border title row for this window. */
  paneBorderStatus: "top" | "bottom" | "off";
  /** Effective native window copy key mode; absent from older observations. */
  modeKeys?: "emacs" | "vi";
  panes: MirrorLayoutPane[];
}

/** Full, incarnation-bound layout authority; replacement semantics remove absent windows. */
export interface MirrorLayoutAuthoritySnapshot {
  readonly session: string;
  readonly runtimeSessionId: string;
  readonly topologyEpoch: number;
  readonly windowLinks: WindowLinkTopology;
  readonly layouts: readonly MirrorLayoutEvent[];
}

/** A pane row of {@link MirrorSessionDescription} — semantic identity only. */
export interface MirrorPaneDescription {
  semanticPaneId: string;
  semanticWindowId: string | null;
  role: string | null;
  paneType: string | null;
  currentCommand: string | null;
  cwd: string | null;
  title: string | null;
  displayName: string;
  displayNameSource: "manual" | "agent" | "process" | "title" | "generated";
  windowName: string | null;
  active: boolean;
  /**
   * #882: a floating pane (tmux 3.7 and later). It is listed, but it has no
   * cell in the tiled layout, so no stream attaches to it or waits for it.
   */
  floating?: true;
}

/** Identity-join diagnostic, stripped of runtime addresses at the boundary. */
export interface MirrorDiagnostic {
  code: string;
  message: string;
  degraded: boolean;
}

export interface MirrorSessionDescription {
  session: string;
  panes: MirrorPaneDescription[];
  diagnostics: MirrorDiagnostic[];
  degraded: boolean;
}
