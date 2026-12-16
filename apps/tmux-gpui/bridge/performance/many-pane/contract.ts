/**
 * The shapes the many-pane benchmark's parts share (card #974).
 *
 * harness.ts owns the scratch tmux fleet, the scratch daemon, the workloads,
 * the CPU sampler and the report. protocol-client.ts speaks the pane-stream
 * protocol the way the native app does. The Rust probe
 * (herdr-client/examples/many_pane_probe.rs) drives the app's own client
 * crate. All times are milliseconds from performance.now() in the process
 * that measured them, and every count is for one scenario run.
 */

/** Pane counts the card asks for. */
export type PaneCount = 4 | 12 | 24;

/** What a pane runs. "target" is the idle pane that keystrokes go to. */
export type PaneRole = "target" | "idle" | "chatty";

export interface FleetPane {
  /** Semantic pane id, the one the pane-stream protocol uses. */
  readonly pane: string;
  /** tmux runtime id, %N. */
  readonly runtimePane: string;
  readonly window: "front" | "back";
  readonly role: PaneRole;
}

/** How the harness tells a client where the session is. */
export interface SessionAddress {
  /** Where the client sends HTTP: the daemon itself, or the local end of an `ssh -L` forward. */
  readonly baseUrl: string;
  /**
   * SSH route (#984): the daemon's own WebSocket origin. The client checks that
   * an issued `webSocketUrl` has this origin, then connects through `baseUrl`'s
   * host instead, as the app does (bridge/config.ts `paneStreamSocketUrl`).
   */
  readonly remoteSocketOrigin?: string;
  readonly ownerToken: string;
  readonly daemonInstanceId: string;
  /** Absolute path of the scratch daemon's daemon.json. */
  readonly daemonRecordPath: string;
  readonly serverId: string;
  readonly generation: string;
  readonly liveSessionId: string;
  readonly workspaceName: string;
  readonly panes: readonly FleetPane[];
}

/** Bytes and requests one client spent, counted at its socket and fetch boundary. */
export interface WireCounters {
  readonly httpRequests: number;
  readonly httpBytesOut: number;
  readonly httpBytesIn: number;
  readonly wsUpgrades: number;
  readonly wsFramesIn: number;
  readonly wsTextFramesIn: number;
  readonly wsBinaryFramesIn: number;
  readonly wsBytesIn: number;
  readonly wsFramesOut: number;
  readonly wsBytesOut: number;
}

export interface PaneCounters {
  /** Full-state deliveries: the first one is the open, later ones are reseeds. */
  readonly seeds: number;
  readonly reseeds: number;
  readonly patches: number;
  readonly commits: number;
  readonly bytesIn: number;
}

export interface StreamClose {
  readonly atMs: number;
  readonly code: number;
  readonly reason: string;
}

/** A `pane-fault` frame the client received (capability 126 only). */
export interface PaneFaultRecord {
  readonly atMs: number;
  readonly pane: string;
  readonly reason: string;
  readonly retryInMs: number;
}

export interface ClientCounters {
  readonly wire: WireCounters;
  readonly panes: Readonly<Record<string, PaneCounters>>;
  readonly closes: readonly StreamClose[];
  /** Per-pane faults; always empty for a client that did not offer 126. */
  readonly paneFaults: readonly PaneFaultRecord[];
}

export type EchoSample =
  | { readonly ok: true; readonly sentAtMs: number; readonly echoAtMs: number }
  | { readonly ok: false; readonly sentAtMs: number; readonly reason: "timeout" | "closed" };

/** One open of a session's streams, from the first request to every pane seeded. */
export interface OpenResult {
  readonly startedAtMs: number;
  /** Whether the daemon granted 126 for this open (false when not asked). */
  readonly manyPane: boolean;
  readonly allSeededAtMs: number;
  /** Counters spent by this open alone. */
  readonly spent: WireCounters;
}

/** A reconnect (#978): a new issue and socket after `drop()`, from the issue to every on-screen pane based. */
export interface ReconnectResult extends OpenResult {
  /** Resume cursors the issue carried; 0 without 126 or when not asked. */
  readonly cursors: number;
  /** Panes whose ready frame said `resumed` for the base the client held; they need no seed. */
  readonly resumed: readonly string[];
  /** Panes whose ready frame said `resumed` for a base the client did not hold. */
  readonly resumeMismatches: readonly string[];
}

export interface ManyPaneClientOptions {
  readonly address: SessionAddress;
  /** Pane to select; its window is "on screen", every other window is hidden. */
  readonly selectedPane: string;
  /** Give up on an open after this long. */
  readonly openTimeoutMs: number;
  /**
   * Many-pane v1 (#975), as the app does behind its preview flag: ask the
   * daemon for capability 126, and only if it is granted offer it and name
   * no warm panes, so panes outside the selected window open as status panes.
   */
  readonly manyPane?: boolean;
}

/** The protocol client's public surface (protocol-client.ts). */
export interface ManyPaneClient {
  /** capabilities POST, attach POST, WebSocket, every pane seeded; hides off-window panes after their first seed, as the app does. */
  open(): Promise<OpenResult>;
  /** Types `marker` into `pane` and resolves when that pane's decoded grid first shows it. */
  echo(pane: string, marker: string, timeoutMs: number): Promise<EchoSample>;
  counters(): ClientCounters;
  /** The pane's decoded screen, rows joined by newlines; null before its first seed. */
  paneText(pane: string): string | null;
  /** Drop the stream the way Session → Home does. open() again is the way back. */
  close(): Promise<void>;
  /**
   * History rows of each decoded pane's replica as the daemon delivered it:
   * rows held plus rows left unloaded (capability 122). Optional for other clients.
   */
  replicaHistoryRows?(): Readonly<Record<string, number>>;
  /**
   * Session → Home with 126 (#978), as the app parks its stream: tell every
   * seeded pane `hidden` on the same socket. Optional for other clients.
   */
  home?(): void;
  /** Back from a parked stream (#978): promote the selected window's panes again. */
  back?(): void;
  /** End the socket abruptly (no close frame) and keep each pane's acknowledged state (#978). */
  drop?(): Promise<void>;
  /**
   * After `drop()`: a new issue and socket (#978). With `resume`, the issue's
   * `stream.manyPane.resume` carries each held pane's acknowledged base. The
   * capabilities answer of the last open is reused, as the app caches it per
   * daemon instance.
   */
  reconnect?(options: { readonly resume: boolean }): Promise<ReconnectResult>;
  /**
   * Resolves with performance.now() the first time `check` holds: checked at
   * once and after every commit, negotiation and close. Rejects after `timeoutMs`.
   */
  whenCurrent?(check: () => boolean, timeoutMs: number): Promise<number>;
}

/** One line the Rust probe prints on stdout. */
export type ProbeLine =
  | {
      readonly type: "ready";
      readonly panes: number;
      readonly openMs: number;
      /** The route its streams took (#984); the harness fails a run whose route differs or is missing. */
      readonly route: "local" | "ssh";
      /** Whether its streams have capability 126 (#1004); the harness fails a run in the other mode. */
      readonly manyPane: boolean;
    }
  | { readonly type: "echo"; readonly index: number; readonly latencyMs: number }
  | { readonly type: "echo-timeout"; readonly index: number }
  | { readonly type: "closed"; readonly reason: string }
  | { readonly type: "done" };

/** One line the harness writes to the Rust probe's stdin. */
export type ProbeCommand =
  | {
      readonly type: "echo";
      readonly samples: number;
      readonly intervalMs: number;
      readonly timeoutMs: number;
    }
  | { readonly type: "stop" };

/** What the Rust probe reads as its first stdin line. */
export interface ProbeStart {
  /** The scratch daemon's record; the local route only, absent with `sshTarget`. */
  readonly daemonRecordPath?: string;
  readonly serverId: string;
  readonly generation: string;
  readonly liveSessionId: string;
  readonly workspaceName: string;
  /** Semantic id of the idle pane to select and type into. */
  readonly targetPane: string;
  readonly markerPrefix: string;
  /**
   * SSH route (#984): the host alias of the owned loopback sshd. With it the
   * probe connects through the app's remote transport (discovery, tunnel,
   * identity proof) with the fixture's `ssh` wrapper first on PATH, and does
   * not read `daemonRecordPath`. Without it, the local route.
   */
  readonly sshTarget?: string;
}
