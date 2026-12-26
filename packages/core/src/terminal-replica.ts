import type {
  CanonicalTerminalReplicaUpdate,
  CanonicalTerminalReplicaSeed,
  SessionRuntimeGeneration,
  TerminalReplicaAddress,
  TerminalReplicaColor,
  TerminalReplicaPatchPayload,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
  TerminalReplicaTombstonePayload,
} from "@tmux-ide/contracts";
import {
  consumeCompactReplicaCapability,
  consumeVerifiedTombstoneInterval,
} from "./terminal-compact-capability.ts";
import {
  freezeOwnedTerminalReplicaRow as freezeRow,
  createOwnedTerminalReplicaRowBuilder,
  isOwnedTerminalReplicaRow,
  TERMINAL_REPLICA_DEFAULT_COLOR,
} from "./terminal-replica-owned-row.ts";
export {
  createProjectedTerminalReplicaRowBuilder,
  TERMINAL_REPLICA_DEFAULT_COLOR,
  TERMINAL_REPLICA_EMPTY_CELL,
  TERMINAL_REPLICA_SPACE_CELL,
  projectedTerminalReplicaCell,
} from "./terminal-replica-owned-row.ts";
export {
  PackedRowArena,
  TerminalReplicaPackedReader,
  type PackedLine,
  type PackedLineFormat,
} from "./terminal-replica-packed-reader.ts";
import {
  isPackedTerminalReplicaRow,
  packedRowInit,
  packedRowsEqual,
  terminalReplicaRowWidth,
} from "./terminal-replica-packed-row.ts";
import {
  hashCanonicalTerminalValue,
  hashCanonicalTerminalValueCooperatively,
  hashTerminalReplicaRowCached,
  hashTerminalReplicaRowCooperatively,
  isTerminalReplicaRowDeeplyFrozen,
  TerminalReplicaRunEncodingCache,
} from "./terminal-replica-hash-cache.ts";

// Only rows validated and copied by this module can bypass a repeated copy.
// External Object.freeze calls do not establish this provenance.
const VALIDATED_PATCH_ROWS = new WeakSet<TerminalReplicaRow>();

const ROW_ARRAY_HASH_CACHE = new WeakMap<
  object,
  { readonly hash: bigint; readonly length: number }
>();
const ROW_SEQUENCE_BASE = 0x100000001b3n;
/** ROW_SEQUENCE_BASE⁻¹ mod 2^64 (Newton's iteration; the base is odd). */
const ROW_SEQUENCE_BASE_INVERSE = (() => {
  let inverse = ROW_SEQUENCE_BASE;
  for (let step = 0; step < 6; step++)
    inverse = BigInt.asUintN(64, inverse * (2n - ROW_SEQUENCE_BASE * inverse));
  return inverse;
})();

export interface TerminalReplicaState extends TerminalReplicaAddress {
  readonly generation: SessionRuntimeGeneration;
  readonly revision: number;
  readonly incarnation: string;
  readonly snapshot: TerminalReplicaSnapshot | null;
  readonly tombstone: TerminalReplicaTombstonePayload | null;
  readonly hash: string;
  /** Digest of the exact last accepted wire frame, for strict replay identity. */
  readonly frameHash: string;
}

export type TerminalReplicaApplyResult =
  | { readonly status: "applied"; readonly state: TerminalReplicaState }
  | { readonly status: "idempotent" | "stale"; readonly state: TerminalReplicaState }
  | {
      readonly status: "gap" | "conflict";
      readonly state: TerminalReplicaState | null;
      readonly expectedRevision: number;
      readonly receivedRevision: number;
    };

export interface TerminalReplicaApplyProfile {
  readonly reusedAuthenticatedFrameHash: boolean;
  readonly trustedCompactAdoption: boolean;
  readonly phaseMicros: Readonly<{
    updateHash: number;
    rowValidationFreeze: number;
    rowEquality: number;
    rowHash: number;
    snapshotHash: number;
  }>;
  readonly counts: Readonly<{
    patchedRows: number;
    validatedCells: number;
    frozenCells: number;
    comparedCells: number;
    rowHashMisses: number;
  }>;
}

export interface TerminalReplicaApplyOptions {
  /**
   * Digest of transport bytes that were authenticated before decoding. This is
   * strict replay identity, not canonical state identity. Callers must omit it
   * for updates that did not pass the representation-hash barrier.
   */
  readonly authenticatedFrameHash?: string;
  /** Opt-in benchmark seam. The ordinary reducer path does not clock or allocate it. */
  readonly instrumentation?: {
    readonly nowMicros: () => number;
    readonly onComplete: (profile: TerminalReplicaApplyProfile) => void;
  };
}

interface MutableTerminalReplicaApplyProfile {
  reusedAuthenticatedFrameHash: boolean;
  trustedCompactAdoption: boolean;
  phaseMicros: {
    updateHash: number;
    rowValidationFreeze: number;
    rowEquality: number;
    rowHash: number;
    snapshotHash: number;
  };
  counts: {
    patchedRows: number;
    validatedCells: number;
    frozenCells: number;
    comparedCells: number;
    rowHashMisses: number;
  };
}

export function blankTerminalReplicaSnapshot(cols: number, rows: number): TerminalReplicaSnapshot {
  const row = blankRow(cols);
  return freezeSnapshot({
    cols,
    rows,
    grid: Array.from({ length: rows }, () => row),
    cursor: { x: 0, y: 0, hidden: false, style: "block", blink: false },
    modes: {
      alternateScreen: false,
      applicationCursor: false,
      applicationKeypad: false,
      bracketedPaste: false,
      insert: false,
      origin: false,
      wraparound: true,
      mouseTracking: false,
      synchronizedOutput: false,
    },
    history: [],
    placements: [],
    bootstrap: { kind: "painted-capture", hiddenState: "unknown" },
  });
}

// Only accepted verified coalesced tombstones need their original interval for replay.
// Weak state keys preserve exact-duplicate idempotency without retaining retired replicas.
const verifiedTombstoneBases = new WeakMap<TerminalReplicaState, number>();

export function applyTerminalReplicaUpdate(
  current: TerminalReplicaState | null,
  update: CanonicalTerminalReplicaUpdate,
  options: TerminalReplicaApplyOptions = {},
): TerminalReplicaApplyResult {
  const profile = options.instrumentation ? createApplyProfile() : undefined;
  const receivedFrameHash = resolveFrameHash(update, options, profile);
  const complete = (result: TerminalReplicaApplyResult): TerminalReplicaApplyResult => {
    if (profile && options.instrumentation) {
      try {
        options.instrumentation.onComplete(freezeProfile(profile));
      } catch {
        // Benchmark observers never own canonical state application.
      }
    }
    return result;
  };
  if (update.type === "terminal.seed") {
    const trustedSnapshot =
      update.hashAlgorithm === "fnv1a64-v1"
        ? consumeCompactReplicaCapability(
            update.snapshot,
            current?.snapshot ?? null,
            update.stateHash,
          )
        : undefined;
    if (profile && trustedSnapshot !== undefined) profile.trustedCompactAdoption = true;
    if (
      update.hashAlgorithm !== "fnv1a64-v1" ||
      (trustedSnapshot === undefined && !terminalReplicaSnapshotIsValid(update.snapshot)) ||
      (trustedSnapshot !== undefined && trustedSnapshot !== update.snapshot)
    ) {
      return complete(
        current
          ? protocolConflict(current, update.revision)
          : {
              status: "conflict",
              state: null,
              expectedRevision: 0,
              receivedRevision: update.revision,
            },
      );
    }
    // Hash the exact immutable snapshot retained by state. Besides avoiding a
    // second deep clone, this seeds the row Merkle cache for the first patch.
    const frozenSnapshot = trustedSnapshot ?? freezeSnapshot(update.snapshot);
    const hash = trustedSnapshot ? update.stateHash : hashTerminalReplicaSnapshot(frozenSnapshot);
    return complete(
      finishTerminalReplicaSeed(current, update, frozenSnapshot, hash, receivedFrameHash),
    );
  }

  if (current === null || current.generation !== update.generation) {
    return complete({
      status: "gap",
      state: current,
      expectedRevision: current === null ? 0 : current.revision + 1,
      receivedRevision: update.revision,
    });
  }
  if (update.hashAlgorithm !== "fnv1a64-v1")
    return complete(protocolConflict(current, update.revision));
  if (
    current.workspaceName !== update.workspaceName ||
    current.semanticPaneId !== update.semanticPaneId
  ) {
    return complete(protocolConflict(current, update.revision));
  }
  if (current.incarnation !== update.incarnation) {
    return complete({
      status: "gap",
      state: current,
      expectedRevision: current.revision + 1,
      receivedRevision: update.revision,
    });
  }
  if (update.revision <= current.revision) {
    if (update.type === "terminal.tombstone") {
      return complete(
        update.revision === current.revision &&
          (update.baseRevision === current.revision - 1 ||
            verifiedTombstoneBases.get(current) === update.baseRevision) &&
          update.stateHash === current.hash &&
          current.tombstone?.reason === update.tombstone.reason &&
          current.frameHash === receivedFrameHash
          ? { status: "idempotent", state: current }
          : update.revision === current.revision
            ? protocolConflict(current, update.revision)
            : { status: "stale", state: current },
      );
    }
    return complete(
      update.revision === current.revision &&
        update.baseRevision === current.revision - 1 &&
        update.stateHash === current.hash &&
        update.cols === current.snapshot?.cols &&
        update.rows === current.snapshot?.rows &&
        current.frameHash === receivedFrameHash
        ? { status: "idempotent", state: current }
        : update.revision === current.revision
          ? protocolConflict(current, update.revision)
          : { status: "stale", state: current },
    );
  }
  const verifiedTombstoneJump =
    update.type === "terminal.tombstone" &&
    update.revision > current.revision + 1 &&
    consumeVerifiedTombstoneInterval(
      update.tombstone,
      current.snapshot,
      update.stateHash,
      update.baseRevision,
      update.revision,
    );
  if (
    update.baseRevision !== current.revision ||
    (update.revision !== current.revision + 1 && !verifiedTombstoneJump)
  ) {
    return complete({
      status: "gap",
      state: current,
      expectedRevision: current.revision + 1,
      receivedRevision: update.revision,
    });
  }
  if (update.type === "terminal.tombstone") {
    if (
      current.snapshot &&
      (update.cols !== current.snapshot.cols || update.rows !== current.snapshot.rows)
    ) {
      return complete(protocolConflict(current, update.revision));
    }
    const hash = hashStable(["tombstone", update.tombstone.reason]);
    if (hash !== update.stateHash) {
      return complete({
        status: "conflict",
        state: current,
        expectedRevision: current.revision + 1,
        receivedRevision: update.revision,
      });
    }
    const state = Object.freeze({
      ...current,
      revision: update.revision,
      snapshot: null,
      tombstone: Object.freeze({ ...update.tombstone }),
      hash,
      frameHash: receivedFrameHash,
    });
    if (verifiedTombstoneJump) verifiedTombstoneBases.set(state, update.baseRevision);
    return complete({ status: "applied", state });
  }
  if (current.snapshot === null) {
    return complete({
      status: "conflict",
      state: current,
      expectedRevision: current.revision + 1,
      receivedRevision: update.revision,
    });
  }
  let snapshot: TerminalReplicaSnapshot;
  const trustedSnapshot = consumeCompactReplicaCapability(
    update.patch,
    current.snapshot,
    update.stateHash,
  );
  let hash: string;
  if (trustedSnapshot !== undefined && trustedSnapshot !== null) {
    if (profile) profile.trustedCompactAdoption = true;
    snapshot = trustedSnapshot;
    hash = update.stateHash;
  } else {
    try {
      snapshot = applyTerminalReplicaPatchProfiled(
        current.snapshot,
        update.patch,
        profile,
        options.instrumentation,
      );
    } catch {
      return complete(protocolConflict(current, update.revision));
    }
    hash = hashTerminalReplicaSnapshotProfiled(snapshot, profile, options.instrumentation);
  }
  if (hash !== update.stateHash || snapshot.cols !== update.cols || snapshot.rows !== update.rows) {
    return complete({
      status: "conflict",
      state: current,
      expectedRevision: current.revision + 1,
      receivedRevision: update.revision,
    });
  }
  const state = Object.freeze({
    ...current,
    revision: update.revision,
    snapshot,
    tombstone: null,
    hash,
    frameHash: receivedFrameHash,
  });
  return complete({ status: "applied", state });
}

function finishTerminalReplicaSeed(
  current: TerminalReplicaState | null,
  update: CanonicalTerminalReplicaSeed,
  frozenSnapshot: TerminalReplicaSnapshot,
  hash: string,
  receivedFrameHash: string,
): TerminalReplicaApplyResult {
  if (
    current &&
    (current.workspaceName !== update.workspaceName ||
      current.semanticPaneId !== update.semanticPaneId)
  ) {
    return protocolConflict(current, update.revision);
  }
  // Generations are opaque UUIDs, not sortable epochs. A live reducer is
  // generation-pinned; callers must discard it and bootstrap a new reducer
  // from a seed during an authenticated daemon-generation transition.
  if (current && current.generation !== update.generation) {
    return protocolConflict(current, update.revision);
  }
  if (
    current &&
    current.incarnation !== update.incarnation &&
    (!isNewerIncarnation(current.incarnation, update.incarnation) ||
      update.revision <= current.revision)
  ) {
    return protocolConflict(current, update.revision);
  }
  if (
    current?.generation === update.generation &&
    current.revision === update.revision &&
    current.hash === hash &&
    update.stateHash === hash &&
    current.incarnation === update.incarnation &&
    current.frameHash === receivedFrameHash
  ) {
    return { status: "idempotent", state: current };
  }
  if (
    current?.generation === update.generation &&
    current.revision === update.revision &&
    current.hash !== update.stateHash
  ) {
    return {
      status: "conflict",
      state: current,
      expectedRevision: current.revision,
      receivedRevision: update.revision,
    };
  }
  if (
    hash !== update.stateHash ||
    update.cols !== update.snapshot.cols ||
    update.rows !== update.snapshot.rows
  ) {
    return {
      status: "conflict",
      state: current,
      expectedRevision: current?.revision ?? 0,
      receivedRevision: update.revision,
    };
  }
  if (
    current?.generation === update.generation &&
    current.incarnation === update.incarnation &&
    update.revision < current.revision
  ) {
    return { status: "stale", state: current };
  }
  const state = Object.freeze({
    workspaceName: update.workspaceName,
    semanticPaneId: update.semanticPaneId,
    generation: update.generation,
    revision: update.revision,
    incarnation: update.incarnation,
    snapshot: frozenSnapshot,
    tombstone: null,
    hash,
    frameHash: receivedFrameHash,
  });
  return { status: "applied", state };
}

// Below 8192 cells the existing synchronous path avoids task/Promise overhead.
// Large seeds copy at most256 cells between turns, including wide rows; history
// is never first cloned/validated in one uninterrupted whole-snapshot pass.
export const TERMINAL_REPLICA_COOPERATIVE_SEED_CELLS = 8192;

export function terminalReplicaUpdateNeedsCooperativeReduction(
  update: CanonicalTerminalReplicaUpdate,
): boolean {
  return (
    update.type === "terminal.seed" &&
    (update.snapshot.grid.length + update.snapshot.history.length) * update.snapshot.cols >=
      TERMINAL_REPLICA_COOPERATIVE_SEED_CELLS
  );
}

/** Large-seed scheduling variant of the ordinary reducer, not a new trust boundary.
 * It preserves the reducer's geometry/wide-cell validation; untrusted wire schema
 * validation remains upstream. Callers supply a real task yield and abort retired
 * work. No state is published and no capability is granted before completion.
 */
export async function applyTerminalReplicaUpdateCooperatively(
  current: TerminalReplicaState | null,
  update: CanonicalTerminalReplicaUpdate,
  options: TerminalReplicaApplyOptions & {
    readonly yieldControl: () => Promise<void>;
    readonly signal?: AbortSignal;
  },
): Promise<TerminalReplicaApplyResult> {
  const check = () => options.signal?.throwIfAborted();
  check();
  if (update.type !== "terminal.seed" || !terminalReplicaUpdateNeedsCooperativeReduction(update))
    return applyTerminalReplicaUpdate(current, update, options);
  const yieldControl = async () => {
    check();
    await options.yieldControl();
    check();
  };
  // Capture identity and metadata before the first yield. Mutable caller cells
  // are copied below; the copied snapshot still must match this admitted hash.
  const admitted = { ...update };
  const profile = options.instrumentation ? createApplyProfile() : undefined;
  const complete = (result: TerminalReplicaApplyResult) => {
    check();
    if (profile && options.instrumentation) {
      try {
        options.instrumentation.onComplete(freezeProfile(profile));
      } catch {
        /* diagnostic only */
      }
    }
    return result;
  };
  const conflict = () =>
    current
      ? protocolConflict(current, admitted.revision)
      : {
          status: "conflict" as const,
          state: null,
          expectedRevision: 0,
          receivedRevision: admitted.revision,
        };
  const trusted =
    admitted.hashAlgorithm === "fnv1a64-v1"
      ? consumeCompactReplicaCapability(
          admitted.snapshot,
          current?.snapshot ?? null,
          admitted.stateHash,
        )
      : undefined;
  if (
    admitted.hashAlgorithm !== "fnv1a64-v1" ||
    (trusted !== undefined && trusted !== admitted.snapshot)
  )
    return complete(conflict());
  let snapshot: TerminalReplicaSnapshot;
  if (trusted !== undefined && trusted !== null) {
    snapshot = trusted;
    if (profile) profile.trustedCompactAdoption = true;
  } else {
    const source = admitted.snapshot;
    const cols = source.cols,
      rows = source.rows;
    const cursor = Object.freeze({ ...source.cursor });
    const modes = Object.freeze({ ...source.modes });
    const bootstrap = Object.freeze({ ...source.bootstrap });
    if (source.grid.length !== rows || cursor.x >= cols || cursor.y >= rows)
      return complete(conflict());
    const historySources = source.history.slice(),
      gridSources = source.grid.slice();
    const placementsSources = source.placements.slice();
    const history: TerminalReplicaRow[] = [],
      grid: TerminalReplicaRow[] = [];
    let work = 0;
    for (const [sources, target] of [
      [historySources, history],
      [gridSources, grid],
    ] as const) {
      for (const row of sources) {
        if (terminalReplicaRowWidth(row) !== cols) return complete(conflict());
        // A packed row's cells are valid by construction; don't build them here.
        if (isPackedTerminalReplicaRow(row)) {
          target.push(row);
          if (++work >= 256) {
            work = 0;
            await yieldControl();
          }
          continue;
        }
        const owned = isOwnedTerminalReplicaRow(row);
        const builder = owned ? null : createOwnedTerminalReplicaRowBuilder();
        let priorWidth = -1;
        const wrapped = row.wrapped;
        for (let index = 0; index < cols; index++) {
          const sourceCell = row.cells[index]!;
          const cell = owned ? sourceCell : builder!.append(sourceCell);
          if ((priorWidth === 2 && cell.width !== 0) || (cell.width === 0 && priorWidth !== 2))
            return complete(conflict());
          priorWidth = cell.width;
          if (++work >= 256) {
            work = 0;
            await yieldControl();
          }
        }
        if (priorWidth === 2) return complete(conflict());
        target.push(owned ? row : builder!.finish(row, wrapped));
      }
    }
    const placements: TerminalReplicaSnapshot["placements"] = [];
    for (const value of placementsSources) {
      const placement = Object.freeze({ ...value });
      if (
        !(
          placement.row < rows &&
          placement.column < cols &&
          placement.row + placement.rows <= rows &&
          placement.column + placement.columns <= cols
        )
      )
        return complete(conflict());
      placements.push(placement);
      if (++work >= 256) {
        work = 0;
        await yieldControl();
      }
    }
    snapshot = Object.freeze({
      ...source,
      cols,
      rows,
      cursor,
      modes,
      bootstrap,
      history: Object.freeze(history),
      grid: Object.freeze(grid),
      placements: Object.freeze(placements),
    }) as unknown as TerminalReplicaSnapshot;
  }
  const authenticated = options.authenticatedFrameHash;
  const frameStart = readProfileClock(options.instrumentation);
  const reuseAuthenticated = Boolean(authenticated && /^[0-9a-f]{16}$/u.test(authenticated));
  if (!reuseAuthenticated) {
    await primeTerminalReplicaRowsHashCooperatively(snapshot.grid, yieldControl);
    await primeTerminalReplicaRowsHashCooperatively(snapshot.history, yieldControl);
  }
  const frameHash = reuseAuthenticated
    ? authenticated!
    : await hashCanonicalTerminalValueCooperatively(
        terminalReplicaFrameIdentity({ ...admitted, snapshot }),
        yieldControl,
        // Bound frame hashing without scheduling a task per few cells.
        32 * 1024,
      );
  if (profile)
    profile.reusedAuthenticatedFrameHash = Boolean(
      authenticated && /^[0-9a-f]{16}$/u.test(authenticated),
    );
  addProfileDuration(profile, "updateHash", frameStart, options.instrumentation);
  const hashStart = readProfileClock(options.instrumentation);
  const hash = trusted
    ? admitted.stateHash
    : await hashTerminalReplicaSnapshotCooperatively(snapshot, yieldControl);
  addProfileDuration(profile, "snapshotHash", hashStart, options.instrumentation);
  return complete(
    finishTerminalReplicaSeed(current, { ...admitted, snapshot }, snapshot, hash, frameHash),
  );
}

export function applyTerminalReplicaPatch(
  current: TerminalReplicaSnapshot,
  patch: TerminalReplicaPatchPayload,
): TerminalReplicaSnapshot {
  return applyTerminalReplicaPatchProfiled(current, patch);
}

function applyTerminalReplicaPatchProfiled(
  current: TerminalReplicaSnapshot,
  patch: TerminalReplicaPatchPayload,
  profile?: MutableTerminalReplicaApplyProfile,
  instrumentation?: TerminalReplicaApplyOptions["instrumentation"],
): TerminalReplicaSnapshot {
  const cols = patch.dimensions?.cols ?? current.cols;
  const rows = patch.dimensions?.rows ?? current.rows;
  const seen = new Set<number>();
  const preparedRows: Array<{ readonly index: number; readonly row: TerminalReplicaRow }> = [];
  const prepareStarted = readProfileClock(instrumentation);
  for (const change of patch.rows) {
    if (
      change.index >= rows ||
      terminalReplicaRowWidth(change.row) !== cols ||
      seen.has(change.index)
    ) {
      throw new TypeError("Malformed terminal replica row patch");
    }
    seen.add(change.index);
    preparedRows.push({ index: change.index, row: validateAndFreezeRow(change.row, profile) });
  }
  addProfileDuration(profile, "rowValidationFreeze", prepareStarted, instrumentation);
  if (profile) profile.counts.patchedRows += preparedRows.length;
  const cursor = patch.cursor ?? current.cursor;
  if (cursor.x >= cols || cursor.y >= rows) throw new TypeError("Terminal cursor is out of bounds");
  if (
    patch.history?.some(
      (row) => terminalReplicaRowWidth(row) !== cols || !terminalReplicaRowIsValid(row),
    )
  )
    throw new TypeError("Malformed terminal replica history");
  if (
    (patch.history !== undefined && patch.historyDelta !== undefined) ||
    (patch.historyDelta?.trim ?? 0) > current.history.length ||
    patch.historyDelta?.append.some(
      (row) => terminalReplicaRowWidth(row) !== cols || !terminalReplicaRowIsValid(row),
    )
  )
    throw new TypeError("Malformed terminal replica history delta");
  if (
    patch.placements?.some(
      (placement) =>
        placement.row + placement.rows > rows || placement.column + placement.columns > cols,
    )
  )
    throw new TypeError("Terminal placement is out of bounds");
  if (cols !== current.cols) {
    const retainedHistory =
      patch.history ??
      (patch.historyDelta
        ? [...current.history.slice(patch.historyDelta.trim), ...patch.historyDelta.append]
        : current.history);
    if (retainedHistory.some((row) => terminalReplicaRowWidth(row) !== cols))
      throw new TypeError("A dimension patch retained old-width terminal history");
  }
  if (
    (cols !== current.cols || rows !== current.rows) &&
    patch.placements === undefined &&
    current.placements.some(
      (placement) =>
        placement.row + placement.rows > rows || placement.column + placement.columns > cols,
    )
  )
    throw new TypeError("A dimension patch retained an out-of-bounds terminal placement");
  let grid: readonly TerminalReplicaRow[];
  if (cols !== current.cols || rows !== current.rows) {
    const empty = blankRow(cols);
    grid = Array.from({ length: rows }, (_, index) => {
      const prior = current.grid[index];
      return prior && terminalReplicaRowWidth(prior) === cols ? prior : empty;
    });
  } else {
    grid = current.grid;
  }
  if (preparedRows.length > 0) {
    const next = [...grid];
    let changed = false;
    for (const change of preparedRows) {
      const equalityStarted = readProfileClock(instrumentation);
      const equal = terminalReplicaRowsEqualProfiled(next[change.index], change.row, profile);
      addProfileDuration(profile, "rowEquality", equalityStarted, instrumentation);
      if (!equal) {
        next[change.index] = change.row;
        changed = true;
      }
    }
    if (changed) grid = next;
  }
  const unchanged =
    cols === current.cols &&
    rows === current.rows &&
    grid === current.grid &&
    patch.cursor === undefined &&
    patch.modes === undefined &&
    patch.history === undefined &&
    patch.historyDelta === undefined &&
    patch.placements === undefined &&
    patch.bootstrap === undefined;
  if (unchanged) return current;
  Object.freeze(grid);
  if (grid !== current.grid && cols === current.cols && rows === current.rows)
    registerGridPatchHash(current.grid, grid, preparedRows, profile, instrumentation);
  let history: readonly TerminalReplicaRow[];
  if (patch.history) {
    history = Object.freeze(patch.history.map(freezeRow));
  } else if (patch.historyDelta) {
    history = deriveTerminalReplicaHistory(
      current.history,
      patch.historyDelta.trim,
      patch.historyDelta.append.map(freezeRow),
    );
  } else {
    history = current.history;
  }
  const candidate = {
    cols,
    rows,
    grid: Object.freeze(grid) as unknown as TerminalReplicaRow[],
    history: history as TerminalReplicaRow[],
    cursor: Object.freeze(patch.cursor ? { ...patch.cursor } : current.cursor),
    modes: Object.freeze(patch.modes ? { ...patch.modes } : current.modes),
    placements: patch.placements
      ? (Object.freeze(
          patch.placements.map((placement) => Object.freeze({ ...placement })),
        ) as unknown as TerminalReplicaSnapshot["placements"])
      : current.placements,
    bootstrap: patch.bootstrap ? Object.freeze({ ...patch.bootstrap }) : current.bootstrap,
  };
  return Object.freeze(candidate) as TerminalReplicaSnapshot;
}

export function terminalReplicaRowsEqual(
  left: TerminalReplicaRow | undefined,
  right: TerminalReplicaRow,
): boolean {
  return terminalReplicaRowsEqualProfiled(left, right);
}

function terminalReplicaRowsEqualProfiled(
  left: TerminalReplicaRow | undefined,
  right: TerminalReplicaRow,
  profile?: MutableTerminalReplicaApplyProfile,
): boolean {
  if (!left || left === right || left.wrapped !== right.wrapped) return left === right;
  const leftPacked = packedRowInit(left);
  const rightPacked = packedRowInit(right);
  if (leftPacked && rightPacked) {
    const equal = packedRowsEqual(leftPacked, rightPacked);
    if (equal !== null) return equal;
  }
  if (left.cells.length !== right.cells.length) return false;
  for (let index = 0; index < left.cells.length; index += 1) {
    if (profile) profile.counts.comparedCells += 1;
    const a = left.cells[index]!;
    const b = right.cells[index]!;
    if (
      a.grapheme !== b.grapheme ||
      a.width !== b.width ||
      a.attributes !== b.attributes ||
      !colorsEqual(a.foreground, b.foreground) ||
      !colorsEqual(a.background, b.background)
    )
      return false;
  }
  return true;
}

export function hashTerminalReplicaSnapshot(snapshot: TerminalReplicaSnapshot): string {
  return hashTerminalReplicaSnapshotProfiled(snapshot);
}

/**
 * Capability 122: the canonical hash of a snapshot whose `history` holds only
 * the newest rows, given the digest of the whole history (see
 * concatTerminalReplicaRowsDigest). Equal to the full snapshot's hash.
 */
export function hashTerminalReplicaSnapshotWithHistoryDigest(
  snapshot: TerminalReplicaSnapshot,
  historyDigest: string,
): string {
  return hashTerminalReplicaSnapshotProfiled(snapshot, undefined, undefined, historyDigest);
}

/**
 * The rows digest is a polynomial fold, H(A ++ B) = H(A)·P^|B| + H(B) mod 2^64,
 * so the digest of older rows extends by newer rows without the older ones.
 */
export function concatTerminalReplicaRowsDigest(
  prefixDigest: string,
  suffix: readonly TerminalReplicaRow[],
): string {
  if (!/^[0-9a-f]{16}$/u.test(prefixDigest)) throw new TypeError("Invalid rows digest");
  const hash = BigInt.asUintN(
    64,
    BigInt(`0x${prefixDigest}`) * pow64(ROW_SEQUENCE_BASE, suffix.length) +
      BigInt(`0x${hashTerminalReplicaRows(suffix)}`),
  );
  return hash.toString(16).padStart(16, "0");
}

/**
 * H(B) from H(A ++ B) and A: the digest left after dropping the oldest rows
 * A of a rows sequence of `remaining` + |A| rows. H(A ++ B) = H(A)·P^|B| + H(B).
 */
export function dropTerminalReplicaRowsDigestPrefix(
  digest: string,
  prefix: readonly TerminalReplicaRow[],
  remaining: number,
): string {
  if (!/^[0-9a-f]{16}$/u.test(digest)) throw new TypeError("Invalid rows digest");
  const hash = BigInt.asUintN(
    64,
    BigInt(`0x${digest}`) -
      BigInt(`0x${hashTerminalReplicaRows(prefix)}`) * pow64(ROW_SEQUENCE_BASE, remaining),
  );
  return hash.toString(16).padStart(16, "0");
}

/** H(A) from H(A ++ B) and B: P is odd, so P^|B| is invertible mod 2^64. */
export function popTerminalReplicaRowsDigestSuffix(
  digest: string,
  suffix: readonly TerminalReplicaRow[],
): string {
  if (!/^[0-9a-f]{16}$/u.test(digest)) throw new TypeError("Invalid rows digest");
  const hash = BigInt.asUintN(
    64,
    (BigInt(`0x${digest}`) - BigInt(`0x${hashTerminalReplicaRows(suffix)}`)) *
      pow64(ROW_SEQUENCE_BASE_INVERSE, suffix.length),
  );
  return hash.toString(16).padStart(16, "0");
}

function hashTerminalReplicaSnapshotProfiled(
  snapshot: TerminalReplicaSnapshot,
  profile?: MutableTerminalReplicaApplyProfile,
  instrumentation?: TerminalReplicaApplyOptions["instrumentation"],
  historyDigest?: string,
): string {
  // Cross-language Merkle stream: each immutable row is FNV-1a over the
  // type-tagged UTF-8 cell stream, then the snapshot hashes fixed-order row
  // digests + metadata. WeakMap caching makes dirty-row patches O(rows), not
  // O(scrollback*cols), without placing host-private hashes on the wire.
  const started = readProfileClock(instrumentation);
  const hash = hashStable([
    "terminal-replica-v1",
    snapshot.cols,
    snapshot.rows,
    hashTerminalReplicaRows(snapshot.grid, profile, instrumentation),
    historyDigest ?? hashTerminalReplicaRows(snapshot.history, profile, instrumentation),
    snapshot.cursor,
    snapshot.modes,
    snapshot.placements,
    snapshot.bootstrap,
  ]);
  addProfileDuration(profile, "snapshotHash", started, instrumentation);
  return hash;
}

export async function hashTerminalReplicaSnapshotCooperatively(
  snapshot: TerminalReplicaSnapshot,
  yieldControl: () => Promise<void>,
): Promise<string> {
  await primeTerminalReplicaRowsHashCooperatively(snapshot.grid, yieldControl);
  await primeTerminalReplicaRowsHashCooperatively(snapshot.history, yieldControl);
  return hashCanonicalTerminalValueCooperatively(
    [
      "terminal-replica-v1",
      snapshot.cols,
      snapshot.rows,
      hashTerminalReplicaRows(snapshot.grid),
      hashTerminalReplicaRows(snapshot.history),
      snapshot.cursor,
      snapshot.modes,
      snapshot.placements,
      snapshot.bootstrap,
    ],
    yieldControl,
  );
}

export function hashTerminalReplicaTombstone(reason: string): string {
  return hashStable(["tombstone", reason]);
}

/** Canonical digest authenticated by a terminal rich-placement descriptor. */
export function hashTerminalWidgetContent(id: string, args: unknown): string {
  return hashTerminalReplicaTombstone(`${id}:${JSON.stringify(args)}`);
}

export function resolveTerminalReplicaColor(
  color: TerminalReplicaColor,
  defaults: { readonly foreground: number; readonly background: number },
  channel: "foreground" | "background",
  indexedPalette: readonly number[],
): number {
  if (color.kind === "default") return defaults[channel];
  if (color.kind === "rgb") return color.value;
  return indexedPalette[color.index] ?? defaults[channel];
}

function blankRow(cols: number): TerminalReplicaRow {
  return Object.freeze({
    cells: Object.freeze(
      Array.from({ length: cols }, () =>
        Object.freeze({
          grapheme: " ",
          width: 1 as const,
          foreground: TERMINAL_REPLICA_DEFAULT_COLOR,
          background: TERMINAL_REPLICA_DEFAULT_COLOR,
          attributes: 0,
        }),
      ),
    ),
    wrapped: false,
  }) as unknown as TerminalReplicaRow;
}

function validateAndFreezeRow(
  row: TerminalReplicaRow,
  profile?: MutableTerminalReplicaApplyProfile,
): TerminalReplicaRow {
  if (isPackedTerminalReplicaRow(row) || VALIDATED_PATCH_ROWS.has(row)) return row;
  for (let index = 0; index < row.cells.length; index += 1) {
    const cell = row.cells[index]!;
    if (profile) profile.counts.validatedCells += 1;
    if (cell.width === 2 && row.cells[index + 1]?.width !== 0)
      throw new TypeError("Malformed terminal replica row");
    if (cell.width === 0 && (index === 0 || row.cells[index - 1]?.width !== 2))
      throw new TypeError("Malformed terminal replica row");
  }
  // Use the same copy owner as seed admission and encoding. Already owned rows
  // retain identity; external rows still receive an immutable detached copy.
  const frozen = freezeRow(row);
  if (profile && frozen !== row) profile.counts.frozenCells += row.cells.length;
  VALIDATED_PATCH_ROWS.add(frozen);
  return frozen;
}

export function freezeTerminalReplicaRow(row: TerminalReplicaRow): TerminalReplicaRow {
  if (!terminalReplicaRowIsValid(row)) throw new TypeError("Malformed terminal replica row");
  return freezeRow(row);
}

function freezeSnapshot(snapshot: TerminalReplicaSnapshot): TerminalReplicaSnapshot {
  return Object.freeze({
    ...snapshot,
    grid: Object.freeze(snapshot.grid.map(freezeRow)),
    history: Object.freeze(snapshot.history.map(freezeRow)),
    cursor: Object.freeze({ ...snapshot.cursor }),
    modes: Object.freeze({ ...snapshot.modes }),
    placements: Object.freeze(snapshot.placements.map((value) => Object.freeze({ ...value }))),
    bootstrap: Object.freeze({ ...snapshot.bootstrap }),
  }) as unknown as TerminalReplicaSnapshot;
}

export function freezeTerminalReplicaSnapshot(
  snapshot: TerminalReplicaSnapshot,
): TerminalReplicaSnapshot {
  if (!terminalReplicaSnapshotIsValid(snapshot)) {
    throw new TypeError("Malformed terminal replica snapshot");
  }
  return freezeSnapshot(snapshot);
}

/** Daemon parser seam: rows are already canonical/frozen, so avoid deep cloning the grid. */
export function assembleTerminalReplicaSnapshot(
  snapshot: TerminalReplicaSnapshot,
): TerminalReplicaSnapshot {
  if (
    snapshot.grid.length !== snapshot.rows ||
    snapshot.cursor.x >= snapshot.cols ||
    snapshot.cursor.y >= snapshot.rows ||
    snapshot.grid.some((row) => terminalReplicaRowWidth(row) !== snapshot.cols)
  ) {
    throw new TypeError("Malformed trusted terminal replica snapshot");
  }
  return Object.freeze({
    ...snapshot,
    grid: Object.freeze(snapshot.grid),
    history: Object.freeze(snapshot.history),
    cursor: Object.freeze(snapshot.cursor),
    modes: Object.freeze(snapshot.modes),
    placements: Object.freeze(snapshot.placements.map((placement) => Object.freeze(placement))),
    bootstrap: Object.freeze(snapshot.bootstrap),
  }) as TerminalReplicaSnapshot;
}

function colorsEqual(left: TerminalReplicaColor, right: TerminalReplicaColor): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "default") return true;
  if (left.kind === "indexed" && right.kind === "indexed") return left.index === right.index;
  return left.kind === "rgb" && right.kind === "rgb" && left.value === right.value;
}

function hashStable(value: unknown): string {
  return hashCanonicalTerminalValue(value);
}

function createApplyProfile(): MutableTerminalReplicaApplyProfile {
  return {
    reusedAuthenticatedFrameHash: false,
    trustedCompactAdoption: false,
    phaseMicros: {
      updateHash: 0,
      rowValidationFreeze: 0,
      rowEquality: 0,
      rowHash: 0,
      snapshotHash: 0,
    },
    counts: {
      patchedRows: 0,
      validatedCells: 0,
      frozenCells: 0,
      comparedCells: 0,
      rowHashMisses: 0,
    },
  };
}

function freezeProfile(profile: MutableTerminalReplicaApplyProfile): TerminalReplicaApplyProfile {
  return Object.freeze({
    reusedAuthenticatedFrameHash: profile.reusedAuthenticatedFrameHash,
    trustedCompactAdoption: profile.trustedCompactAdoption,
    phaseMicros: Object.freeze({ ...profile.phaseMicros }),
    counts: Object.freeze({ ...profile.counts }),
  });
}

function resolveFrameHash(
  update: CanonicalTerminalReplicaUpdate,
  options: TerminalReplicaApplyOptions,
  profile?: MutableTerminalReplicaApplyProfile,
): string {
  const authenticated = options.authenticatedFrameHash;
  if (authenticated && /^[0-9a-f]{16}$/u.test(authenticated)) {
    if (profile) profile.reusedAuthenticatedFrameHash = true;
    return authenticated;
  }
  const started = readProfileClock(options.instrumentation);
  const hash = hashStable(terminalReplicaFrameIdentity(update));
  addProfileDuration(profile, "updateHash", started, options.instrumentation);
  return hash;
}

/**
 * What a frame hash covers. A seed's rows enter as their row-sequence hashes,
 * which the replica caches per frozen row, so a seed carrying a pane's whole
 * history is not walked cell by cell a second time (#706). Every other field
 * enters as is. The cooperative and ordinary paths must agree: a redelivered
 * seed whose frame hash differs is a protocol conflict, not idempotent.
 */
function terminalReplicaFrameIdentity(update: CanonicalTerminalReplicaUpdate): unknown {
  if (update.type === "terminal.patch") {
    // #708: a flood patch appends many history rows the interpreter has just
    // hashed; enter them, and the changed screen rows, by their row hashes.
    const { rows, history, historyDelta, ...rest } = update.patch;
    return [
      "terminal-replica-patch-frame-v2",
      { ...update, patch: rest },
      rows.map(({ index, row }) => [index, hashTerminalReplicaRow(row)]),
      history === undefined ? null : hashTerminalReplicaRows(history),
      historyDelta === undefined
        ? null
        : [historyDelta.trim, hashTerminalReplicaRows(historyDelta.append)],
    ];
  }
  if (update.type !== "terminal.seed") return update;
  const { grid, history, ...rest } = update.snapshot;
  return [
    "terminal-replica-frame-v2",
    { ...update, snapshot: rest },
    hashTerminalReplicaRows(grid),
    hashTerminalReplicaRows(history),
  ];
}

function readProfileClock(
  instrumentation: TerminalReplicaApplyOptions["instrumentation"] | undefined,
): number | undefined {
  if (!instrumentation) return undefined;
  try {
    const value = instrumentation.nowMicros();
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function addProfileDuration(
  profile: MutableTerminalReplicaApplyProfile | undefined,
  phase: keyof MutableTerminalReplicaApplyProfile["phaseMicros"],
  startedAtMicros: number | undefined,
  instrumentation: TerminalReplicaApplyOptions["instrumentation"] | undefined,
): void {
  if (!profile || startedAtMicros === undefined) return;
  const endedAtMicros = readProfileClock(instrumentation);
  if (endedAtMicros === undefined || endedAtMicros < startedAtMicros) return;
  profile.phaseMicros[phase] += endedAtMicros - startedAtMicros;
}

function protocolConflict(
  current: TerminalReplicaState,
  receivedRevision: number,
): TerminalReplicaApplyResult {
  return {
    status: "conflict",
    state: current,
    expectedRevision: current.revision + 1,
    receivedRevision,
  };
}

function isNewerIncarnation(current: string, candidate: string): boolean {
  const currentEpoch = /:([0-9]+)$/u.exec(current)?.[1];
  const candidateEpoch = /:([0-9]+)$/u.exec(candidate)?.[1];
  return (
    currentEpoch !== undefined &&
    candidateEpoch !== undefined &&
    Number(candidateEpoch) > Number(currentEpoch)
  );
}

function hashTerminalReplicaRow(
  row: TerminalReplicaRow,
  profile?: MutableTerminalReplicaApplyProfile,
  instrumentation?: TerminalReplicaApplyOptions["instrumentation"],
  encodingCache?: TerminalReplicaRunEncodingCache,
): string {
  const started = readProfileClock(instrumentation);
  const hash = hashTerminalReplicaRowCached(
    row,
    profile ? () => (profile.counts.rowHashMisses += 1) : undefined,
    encodingCache,
  );
  addProfileDuration(profile, "rowHash", started, instrumentation);
  return hash;
}

export function hashTerminalReplicaRows(
  rows: readonly TerminalReplicaRow[],
  profile?: MutableTerminalReplicaApplyProfile,
  instrumentation?: TerminalReplicaApplyOptions["instrumentation"],
): string {
  const cached = ROW_ARRAY_HASH_CACHE.get(rows);
  if (cached) return cached.hash.toString(16).padStart(16, "0");
  const encodingCache = rows.length >= 64 ? new TerminalReplicaRunEncodingCache() : undefined;
  const hash = foldRowHashes(rows, 0, rows.length, (row) =>
    hashTerminalReplicaRow(row, profile, instrumentation, encodingCache),
  );
  if (Object.isFrozen(rows) && rows.every(isTerminalReplicaRowDeeplyFrozen))
    ROW_ARRAY_HASH_CACHE.set(rows, { hash, length: rows.length });
  return hash.toString(16).padStart(16, "0");
}

export async function primeTerminalReplicaRowsHashCooperatively(
  rows: readonly TerminalReplicaRow[],
  yieldControl: () => Promise<void>,
): Promise<void> {
  if (ROW_ARRAY_HASH_CACHE.has(rows)) return;
  let hash = 0n;
  for (let index = 0; index < rows.length; index += 1) {
    hash = BigInt.asUintN(
      64,
      hash * ROW_SEQUENCE_BASE +
        BigInt(`0x${await hashTerminalReplicaRowCooperatively(rows[index]!, yieldControl)}`),
    );
    if ((index + 1) % 64 === 0) await yieldControl();
  }
  if (Object.isFrozen(rows) && rows.every(isTerminalReplicaRowDeeplyFrozen))
    ROW_ARRAY_HASH_CACHE.set(rows, { hash, length: rows.length });
}

function registerGridPatchHash(
  previous: readonly TerminalReplicaRow[],
  next: readonly TerminalReplicaRow[],
  changes: readonly { readonly index: number; readonly row: TerminalReplicaRow }[],
  profile?: MutableTerminalReplicaApplyProfile,
  instrumentation?: TerminalReplicaApplyOptions["instrumentation"],
): void {
  const prior = ROW_ARRAY_HASH_CACHE.get(previous);
  // A cached sequence proves that every retained row is deeply immutable.
  // Without that proof (including cold or external snapshots), hash normally.
  // Dense scrolling is cheaper as one linear fold than repeated polynomial
  // replacements; preserve that path when more than a quarter of rows change.
  if (!prior || changes.length > previous.length / 4) return;
  let hash = prior.hash;
  for (const { index } of changes) {
    const row = next[index]!;
    if (row === previous[index]) continue;
    if (!isTerminalReplicaRowDeeplyFrozen(row)) return;
    const before = BigInt(`0x${hashTerminalReplicaRow(previous[index]!)}`);
    const after = BigInt(`0x${hashTerminalReplicaRow(row, profile, instrumentation)}`);
    hash = BigInt.asUintN(
      64,
      hash + (after - before) * pow64(ROW_SEQUENCE_BASE, prior.length - 1 - index),
    );
  }
  // applyTerminalReplicaPatch owns/froze this array and validates unique indices.
  // The polynomial is unchanged: replace only each changed row's contribution.
  ROW_ARRAY_HASH_CACHE.set(next, { hash, length: next.length });
}

export function registerTerminalReplicaRowsDeltaHash(
  previous: readonly TerminalReplicaRow[],
  next: readonly TerminalReplicaRow[],
  trim: number,
  append: readonly TerminalReplicaRow[],
): void {
  hashTerminalReplicaRows(previous);
  const prior = ROW_ARRAY_HASH_CACHE.get(previous);
  if (!prior) return;
  // The caller built `next`; nothing proves its rows, so check every one.
  if (Object.isFrozen(next) && next.every(isTerminalReplicaRowDeeplyFrozen))
    ROW_ARRAY_HASH_CACHE.set(next, {
      hash: rowsDeltaHash(previous, prior, trim, append),
      length: next.length,
    });
}

/**
 * #994: the history after a delta, built here so its shape is known: the
 * retained rows are `previous`'s own. A cached `previous` proves those rows
 * deeply frozen, so only the appended rows are checked, O(append).
 */
export function deriveTerminalReplicaHistory(
  previous: readonly TerminalReplicaRow[],
  trim: number,
  append: readonly TerminalReplicaRow[],
): readonly TerminalReplicaRow[] {
  const rows = sliceTerminalReplicaRows(previous, trim);
  for (const row of append) rows.push(row);
  const next = Object.freeze(rows);
  const prior = ROW_ARRAY_HASH_CACHE.get(previous);
  if (prior && append.every(isTerminalReplicaRowDeeplyFrozen))
    ROW_ARRAY_HASH_CACHE.set(next, {
      hash: rowsDeltaHash(previous, prior, trim, append),
      length: next.length,
    });
  else registerTerminalReplicaRowsDeltaHash(previous, next, trim, append);
  recordHistoryWindow(previous, next, trim);
  return next;
}

/**
 * #994: `rows.slice(start, end)` for 0 ≤ start, end. V8 slices a frozen
 * array element by element, about 20 ns a row. A loop copies a few rows at
 * about 4 ns a row; for more, copying the whole array with Array.from (well
 * under 1 ns a row) and cutting the copy is about a hundred times faster.
 */
export function sliceTerminalReplicaRows(
  rows: readonly TerminalReplicaRow[],
  start: number,
  end = rows.length,
): TerminalReplicaRow[] {
  if (!Object.isFrozen(rows)) return rows.slice(start, end);
  const stop = Math.min(end, rows.length);
  if (16 * (stop - start) < rows.length) {
    const few: TerminalReplicaRow[] = [];
    for (let index = start; index < stop; index++) few.push(rows[index]!);
    return few;
  }
  const copy = Array.from(rows);
  if (end < copy.length) copy.length = Math.max(0, end);
  copy.splice(0, start);
  return copy;
}

function rowsDeltaHash(
  previous: readonly TerminalReplicaRow[],
  prior: { readonly hash: bigint; readonly length: number },
  trim: number,
  append: readonly TerminalReplicaRow[],
): bigint {
  let hash = 0n;
  if (trim < prior.length) {
    // The trimmed rows are a prefix: H(A ++ B) = H(A)·P^|B| + H(B). When every
    // row is trimmed, as in a flood, nothing of the old digest is left.
    hash = prior.hash;
    if (trim > 0)
      hash -=
        foldRowHashes(previous, 0, trim, (row) => hashTerminalReplicaRow(row)) *
        pow64(ROW_SEQUENCE_BASE, prior.length - trim);
  }
  if (append.length === 0) return BigInt.asUintN(64, hash);
  const encodingCache = append.length >= 64 ? new TerminalReplicaRunEncodingCache() : undefined;
  const appended = foldRowHashes(append, 0, append.length, (row) =>
    hashTerminalReplicaRow(row, undefined, undefined, encodingCache),
  );
  return BigInt.asUintN(64, hash * pow64(ROW_SEQUENCE_BASE, append.length) + appended);
}

/**
 * The polynomial fold of row digests start..end: each step is h·P + digest mod
 * 2^64 on two 32-bit words. BigInt steps cost about 0.3 µs a row, 3 ms for a
 * full history (#1000). P is 2^40 + 0x1b3 (ROW_SEQUENCE_BASE).
 */
function foldRowHashes(
  rows: readonly TerminalReplicaRow[],
  start: number,
  end: number,
  hashRow: (row: TerminalReplicaRow) => string,
): bigint {
  let low = 0;
  let high = 0;
  for (let index = start; index < end; index += 1) {
    const row = rows[index]!;
    const packed = packedRowInit(row);
    let rowLow: number;
    let rowHigh: number;
    if (packed) {
      rowLow = packed.low;
      rowHigh = packed.high;
    } else {
      const digest = hashRow(row);
      rowHigh = Number.parseInt(digest.slice(0, 8), 16);
      rowLow = Number.parseInt(digest.slice(8), 16);
    }
    const product = low * 0x1b3;
    const sum = (product >>> 0) + rowLow;
    high =
      (Math.imul(high, 0x1b3) +
        Math.floor(product / 0x1_0000_0000) +
        (low << 8) +
        rowHigh +
        (sum > 0xffffffff ? 1 : 0)) >>>
      0;
    low = sum >>> 0;
  }
  return (BigInt(high) << 32n) | BigInt(low);
}

/**
 * #994: a history built by deriveTerminalReplicaHistory is a window on one
 * row stream, `offset` rows past the stream's start. Only the stream's newest
 * window (its tip) extends it: a second child of an older window would put
 * other rows at the same positions, so that child starts a new stream.
 */
interface HistoryWindow {
  readonly stream: { tip: readonly TerminalReplicaRow[] };
  readonly offset: number;
}
const HISTORY_WINDOWS = new WeakMap<readonly TerminalReplicaRow[], HistoryWindow>();

function recordHistoryWindow(
  previous: readonly TerminalReplicaRow[],
  next: readonly TerminalReplicaRow[],
  trim: number,
): void {
  if (!Object.isFrozen(previous)) return;
  let parent = HISTORY_WINDOWS.get(previous);
  if (!parent || parent.stream.tip !== previous) {
    parent = { stream: { tip: previous }, offset: 0 };
    HISTORY_WINDOWS.set(previous, parent);
  }
  parent.stream.tip = next;
  HISTORY_WINDOWS.set(next, { stream: parent.stream, offset: parent.offset + trim });
}

/**
 * How many rows `target` trimmed from `baseline` when both are windows of one
 * stream: then `target[i] === baseline[shift + i]`, the same row object, for
 * every `shift + i < baseline.length`. Null when that is not proved: a
 * replaced history (a reflow, a clear), a branch, unrelated arrays.
 */
export function terminalReplicaHistoryShift(
  baseline: readonly TerminalReplicaRow[],
  target: readonly TerminalReplicaRow[],
): number | null {
  if (baseline === target) return 0;
  const from = HISTORY_WINDOWS.get(baseline);
  const to = HISTORY_WINDOWS.get(target);
  if (!from || !to || from.stream !== to.stream || to.offset < from.offset) return null;
  return to.offset - from.offset;
}

function pow64(base: bigint, exponent: number): bigint {
  let result = 1n;
  let factor = base;
  let power = exponent;
  while (power > 0) {
    if (power % 2 === 1) result = BigInt.asUintN(64, result * factor);
    factor = BigInt.asUintN(64, factor * factor);
    power = Math.floor(power / 2);
  }
  return result;
}

function terminalReplicaSnapshotIsValid(snapshot: TerminalReplicaSnapshot): boolean {
  if (
    snapshot.grid.length !== snapshot.rows ||
    snapshot.cursor.x >= snapshot.cols ||
    snapshot.cursor.y >= snapshot.rows
  )
    return false;
  for (const row of [...snapshot.history, ...snapshot.grid]) {
    if (terminalReplicaRowWidth(row) !== snapshot.cols || !terminalReplicaRowIsValid(row))
      return false;
  }
  return snapshot.placements.every(
    (placement) =>
      placement.row < snapshot.rows &&
      placement.column < snapshot.cols &&
      placement.row + placement.rows <= snapshot.rows &&
      placement.column + placement.columns <= snapshot.cols,
  );
}

function terminalReplicaRowIsValid(row: TerminalReplicaRow): boolean {
  if (isPackedTerminalReplicaRow(row)) return true;
  for (let index = 0; index < row.cells.length; index += 1) {
    const width = row.cells[index]!.width;
    if (width === 2 && row.cells[index + 1]?.width !== 0) return false;
    if (width === 0 && (index === 0 || row.cells[index - 1]?.width !== 2)) return false;
  }
  return true;
}
