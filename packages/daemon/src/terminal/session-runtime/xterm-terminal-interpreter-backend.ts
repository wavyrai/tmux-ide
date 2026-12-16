import {
  isNativeBootstrapCapture,
  type NativeGridCapture,
  type NativeGridCaptureRow,
  type NativeHistoryPiece,
} from "../mirror/native-grid-capture.ts";
import { projectNativeGridRow } from "../mirror/native-grid-projection.ts";
import type { MirrorObservedTerminalModes } from "../mirror/events.ts";
import { Terminal } from "@tmux-ide/xterm-headless";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type {
  TerminalReplicaCell,
  TerminalReplicaColor,
  TerminalReplicaModes,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import { createProjectedTerminalReplicaRowBuilder, sliceTerminalReplicaRows } from "@tmux-ide/core";
import {
  DAEMON_HISTORY_ROW_CAP,
  type TerminalInterpreterBackend,
  type TerminalInterpreterBackendFactoryOptions,
  type TerminalInterpreterBackendProjection,
} from "./terminal-interpreter-backend.ts";

/** Pinned xterm 6 adapter and the rollback oracle for native backends. */
export class XtermTerminalInterpreterBackend implements TerminalInterpreterBackend {
  readonly kind = "xterm";
  readonly #terminal: Terminal;
  readonly #rowCache = new WeakMap<object, CachedRow>();
  #scrollEpoch = 0;
  readonly #historyLimit: number;
  #collecting = false;
  #lastYbase: number | null = null;
  #lastScrollEpoch = 0;
  #lastViewportY = 0;
  #lastBufferType = "normal";
  #hasProjected = false;
  #bufferChangedSinceProjection = false;
  #mouseUtf8 = false;
  #capturedAlternate = false;
  #nativeReseedRequired = false;
  #nativeModesObserved = false;
  #historyProjectionInvalidated = false;
  #scrollOnClear: boolean | undefined;
  /** #873: tmux history rows older than the oldest row held (see omittedHistory). */
  #omittedHistory = 0;
  /** #873: the most history rows held; rows pushed past it count as left out. */
  readonly #historyRowCap: number;

  constructor(options: TerminalInterpreterBackendFactoryOptions) {
    const historyLimit = options.historyLimit ?? options.scrollback;
    this.#historyLimit = historyLimit;
    this.#historyRowCap = options.historyRowCap ?? DAEMON_HISTORY_ROW_CAP;
    this.#terminal = new Terminal({
      cols: options.cols,
      rows: options.rows,
      // One row of headroom over what the replica may hold (the limit, or a
      // larger captured history): xterm must not recycle the row a scroll
      // adds before #collectHistory sees it.
      scrollback:
        historyLimit > 0 ? Math.max(options.scrollback, historyLimit) + 1 : options.scrollback,
      tmuxHistoryLimit: historyLimit,
      allowProposedApi: true,
    });
    this.#terminal.loadAddon(new Unicode11Addon());
    this.#terminal.unicode.activeVersion = "11";
    this.#terminal.buffer.onBufferChange((buffer) => {
      // A normal→alternate→normal round trip can occur within one write.
      // Its scroll notifications are not normal-history append operations.
      this.#bufferChangedSinceProjection = true;
      if (this.#capturedAlternate && buffer.type === "normal") this.#nativeReseedRequired = true;
    });
    // Stock tmux retains DECSET 1005 independently of SGR. xterm no longer
    // interprets it; retain the flag for renderer-neutral mouse encoding truth.
    for (const [final, enabled] of [
      ["h", true],
      ["l", false],
    ] as const) {
      this.#terminal.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        if (params.includes(1005)) this.#mouseUtf8 = enabled;
        return false;
      });
    }
    this.#terminal.parser.registerEscHandler({ final: "c" }, () => {
      this.#mouseUtf8 = false;
      this.#historyProjectionInvalidated = true;
      return false;
    });
    this.#terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
      if (params[0] === 3) this.#historyProjectionInvalidated = true;
      if (
        params[0] === 2 &&
        this.#nativeModesObserved &&
        this.#scrollOnClear === undefined &&
        this.#terminal.buffer.active.type === "normal"
      )
        this.#nativeReseedRequired = true;
      return false;
    });
    this.#terminal.onScroll(() => {
      // tmux retains normal history while alternate rows scroll independently.
      // Neither captured nor live alternate scrolling may trim that history.
      if (this.#terminal.buffer.active.type !== "normal") return;
      this.#scrollEpoch += 1;
      this.#collectHistory();
    });
    const core = (
      this.#terminal as unknown as {
        _core?: { coreService?: unknown };
      }
    )._core;
    if (!core?.coreService) {
      this.#terminal.dispose();
      throw new Error("Unsupported @tmux-ide/xterm-headless private API shape");
    }
  }

  /**
   * tmux at its history-limit collects the oldest tenth of history before a
   * scroll would pass it (grid_collect_history), so its history_size moves
   * between 0.9 and 1.0 of the limit. Recycling one row at a time instead kept
   * the replica at the limit, and the owner's history-size check then reseeded
   * the whole pane each time its output paused. The projection reports the
   * collection as an ordinary history trim.
   */
  startHistoryCollection(): void {
    this.#collecting = true;
    this.#enforceRowCap();
    this.#lastYbase = this.#normalBuffer()?.ybase ?? null;
  }

  historyRowCap(): number {
    return this.#historyRowCap;
  }

  /**
   * #873: hold at most #historyRowCap history rows. The oldest rows past it
   * are dropped here and counted as left out, so tmux's history size is still
   * the rows held plus the rows left out. tmux itself keeps them.
   */
  #enforceRowCap(): void {
    const buffer = this.#normalBuffer();
    if (!buffer || buffer.ybase <= this.#historyRowCap) return;
    const extra = buffer.ybase - this.#historyRowCap;
    buffer.lines.trimStart(extra);
    buffer.ybase -= extra;
    buffer.ydisp = Math.max(0, buffer.ydisp - extra);
    this.#setOmittedHistory(this.#omittedHistory + extra);
    // No projection invalidation: the incremental projection reads a trim at
    // the old end like tmux's own collection, so a scroll at the cap stays a
    // one-row delta. Seeds and prepends invalidate on their own.
  }

  #normalBuffer() {
    return (
      this.#terminal as unknown as {
        _core?: {
          buffers?: {
            normal?: {
              ybase: number;
              ydisp: number;
              lines: {
                length: number;
                maxLength: number;
                trimStart(count: number): void;
                get(index: number): { isWrapped: boolean } | undefined;
                splice(start: number, deleteCount: number, ...items: NativeImportLine[]): void;
              };
            };
          };
        };
      }
    )._core?.buffers?.normal;
  }

  omittedHistory(): number {
    return this.#omittedHistory;
  }

  /**
   * The parser's own erase-in-display collection counts only the rows held.
   * While tmux holds older rows than these, turn it off: #collectHistory then
   * collects after each of the erase's scrolls instead, which leaves the same
   * rows as tmux's collection before it.
   */
  #setOmittedHistory(count: number): void {
    this.#omittedHistory = count;
    this.#terminal.options.tmuxHistoryLimit =
      count > 0 ? Number.MAX_SAFE_INTEGER : this.#historyLimit;
  }

  #collectHistory(): void {
    const buffer = this.#normalBuffer();
    if (!buffer) return;
    const before = this.#lastYbase;
    const limit = this.#historyLimit;
    const omitted = this.#omittedHistory;
    // Only a plain one-row scroll from at or above the limit is collected
    // here. ED2 collects before its own scrolls (one-column.patch), and any
    // other change (reset, resize, a capped ring) is left alone: a history
    // that still differs from tmux is caught by the owner's size check.
    // tmux's history size counts the rows a native seed left out, and its
    // collection drops the oldest rows: those first, then rows held.
    if (
      this.#collecting &&
      limit > 0 &&
      before !== null &&
      omitted + before >= limit &&
      buffer.ybase === before + 1
    ) {
      const collected = Math.min(omitted + buffer.ybase, Math.max(1, Math.floor(limit / 10)));
      const fromOmitted = Math.min(omitted, collected);
      if (fromOmitted > 0) this.#setOmittedHistory(omitted - fromOmitted);
      const trim = collected - fromOmitted;
      if (trim > 0) {
        buffer.lines.trimStart(trim);
        buffer.ybase -= trim;
        buffer.ydisp = Math.max(0, buffer.ydisp - trim);
      }
    }
    if (this.#collecting) this.#enforceRowCap();
    this.#lastYbase = buffer.ybase;
  }

  get cols(): number {
    return this.#terminal.cols;
  }

  get rows(): number {
    return this.#terminal.rows;
  }

  graphicsCursor(): { x: number; line: number; alternate: boolean } {
    const buffer = this.#terminal.buffer.active;
    return {
      x: Math.min(buffer.cursorX, this.#terminal.cols - 1),
      line: buffer.baseY + buffer.cursorY,
      alternate: buffer.type === "alternate",
    };
  }

  graphicsViewportTop(): number {
    return this.#terminal.buffer.active.baseY;
  }

  write(data: Uint8Array | string): Promise<void> {
    return new Promise((resolve) => this.#terminal.write(data, resolve));
  }

  canImportNativeGrid(): boolean {
    const buffer = (this.#terminal.buffer.active as unknown as { _buffer?: NativeImportBuffer })
      ._buffer;
    const handler = (
      this.#terminal as unknown as { _core?: { _inputHandler?: { _curAttrData?: unknown } } }
    )._core?._inputHandler;
    return (
      !!buffer &&
      typeof buffer.getBlankLine === "function" &&
      typeof buffer.getNullCell === "function" &&
      typeof buffer.lines?.push === "function" &&
      Number.isSafeInteger(buffer.lines.maxLength) &&
      !!handler?._curAttrData &&
      typeof (this.#terminal.buffer.active.getNullCell() as unknown as NativeImportCell)
        .setFromCharData === "function" &&
      typeof buffer.getBlankLine(undefined, false).setCell === "function"
    );
  }

  importNativeGrid(snapshot: NativeGridCapture): boolean {
    if (
      !this.canImportNativeGrid() ||
      !isNativeBootstrapCapture(snapshot) ||
      !snapshot.currentAttributes ||
      snapshot.cols !== this.cols ||
      snapshot.rows !== this.rows
    )
      return false;
    // Version-pinned xterm 6 buffer seam. Import only into a fresh replacement,
    // before any live bytes; normal parser BCE and SGR processing remain intact.
    const buffer = (this.#terminal.buffer.active as unknown as { _buffer: NativeImportBuffer })
      ._buffer;
    const handler = (
      this.#terminal as unknown as {
        _core: { _inputHandler: { _curAttrData: { fg: number; bg: number } } };
      }
    )._core._inputHandler;
    if (
      !buffer ||
      typeof buffer.getBlankLine !== "function" ||
      typeof buffer.getNullCell !== "function" ||
      typeof buffer.lines?.push !== "function" ||
      !handler?._curAttrData
    )
      throw new Error("Unsupported @tmux-ide/xterm-headless 6 native import shape");
    // Public getNullCell allocates a scratch cell. The private buffer method
    // returns its shared erasure template, which must never receive text.
    const cell = this.#terminal.buffer.active.getNullCell() as unknown as NativeImportCell;
    if (typeof cell.setFromCharData !== "function")
      throw new Error("Unsupported @tmux-ide/xterm-headless 6 native cell shape");
    const omitted = snapshot.omittedHistory ?? 0;
    if (!Number.isSafeInteger(omitted) || omitted < 0) return false;
    if (buffer.lines.maxLength < snapshot.grid.length) return false;
    buffer.lines.length = 0;
    for (let index = 0; index < snapshot.grid.length; index++) {
      const row = projectNativeGridRow(
        snapshot.grid[index],
        snapshot.cols,
        0,
        index > 0 && (snapshot.grid[index - 1]!.flags & 1) !== 0,
      )!;
      const line = buffer.getBlankLine(undefined, row.wrapped);
      if (typeof line.setCell !== "function")
        throw new Error("Unsupported @tmux-ide/xterm-headless 6 native line shape");
      for (let column = 0; column < row.cells.length; column++) {
        const projected = row.cells[column]!;
        cell.setFromCharData([0, projected.grapheme, projected.width, 0]);
        [cell.fg, cell.bg] = nativeImportAttributes(projected);
        line.setCell(column, cell);
      }
      buffer.lines.push(line);
    }
    buffer.ybase = snapshot.history;
    buffer.ydisp = snapshot.history;
    buffer.x = snapshot.cursor[0];
    buffer.y = snapshot.cursor[1];
    const [attributes, foreground, background, underline] = snapshot.currentAttributes;
    const current = projectNativeGridRow(
      {
        flags: 0,
        used: 1,
        cells: [
          {
            flags: 0,
            width: 1,
            text: "",
            bytesHex: "",
            attributes,
            foreground,
            background,
            underline,
            link: 0,
            storageFlags: 0,
          },
        ],
      },
      1,
    )!.cells[0]!;
    [handler._curAttrData.fg, handler._curAttrData.bg] = nativeImportAttributes(current);
    this.#setOmittedHistory(omitted);
    this.#historyProjectionInvalidated = true;
    return true;
  }

  prependNativeHistory(piece: NativeHistoryPiece): boolean {
    const omitted = this.#omittedHistory;
    const buffer = this.#normalBuffer();
    if (
      !buffer ||
      omitted <= 0 ||
      this.#terminal.buffer.active.type !== "normal" ||
      piece.cols !== this.cols ||
      piece.historySize !== omitted + buffer.ybase ||
      !Number.isSafeInteger(piece.firstRow) ||
      piece.firstRow < 0 ||
      piece.firstRow >= omitted ||
      piece.firstRow + piece.rows.length < omitted ||
      !this.canImportNativeGrid()
    )
      return false;
    // Rows numbered below the oldest row held; a piece can overlap rows held.
    const count = omitted - piece.firstRow;
    if (buffer.lines.length + count > buffer.lines.maxLength) return false;
    const lines = piece.rows
      .slice(0, count)
      .map((row, index) =>
        this.#nativeLine(row, index > 0 && (piece.rows[index - 1]!.flags & 1) !== 0),
      );
    // In slices: one call with every row as an argument can exceed the stack.
    for (let offset = 0; offset < lines.length; offset += 4096)
      buffer.lines.splice(offset, 0, ...lines.slice(offset, offset + 4096));
    // The import marked the row that was oldest as unwrapped: it had no row before it.
    const boundary = buffer.lines.get(count);
    if (boundary) boundary.isWrapped = (piece.rows[count - 1]!.flags & 1) !== 0;
    buffer.ybase += count;
    buffer.ydisp += count;
    if (this.#lastYbase !== null) this.#lastYbase += count;
    this.#setOmittedHistory(piece.firstRow);
    this.#enforceRowCap();
    this.#historyProjectionInvalidated = true;
    return true;
  }

  /** One native row as a parser line, as importNativeGrid writes it. */
  #nativeLine(source: NativeGridCaptureRow, wrapped: boolean): NativeImportLine {
    const buffer = (this.#terminal.buffer.active as unknown as { _buffer: NativeImportBuffer })
      ._buffer;
    const cell = this.#terminal.buffer.active.getNullCell() as unknown as NativeImportCell;
    const row = projectNativeGridRow(source, this.cols, 0, wrapped)!;
    const line = buffer.getBlankLine(undefined, row.wrapped);
    for (let column = 0; column < row.cells.length; column++) {
      const projected = row.cells[column]!;
      cell.setFromCharData([0, projected.grapheme, projected.width, 0]);
      [cell.fg, cell.bg] = nativeImportAttributes(projected);
      line.setCell(column, cell);
    }
    return line;
  }

  prioritizeNextWrite(): void {
    this.#terminal.prioritizeNextWrite();
  }

  registerOscHandler(identifier: number, handler: (data: string) => boolean): () => void {
    const disposable = this.#terminal.parser.registerOscHandler(identifier, handler);
    return () => disposable.dispose();
  }

  resize(cols: number, rows: number): void {
    // Native tmux is authoritative for transitions through one column. The
    // parser deliberately skips its incompatible wide-cell reflow in this case.
    if (cols !== this.cols && (cols === 1 || this.cols === 1)) this.#nativeReseedRequired = true;
    if (cols !== this.cols || rows !== this.rows) this.#historyProjectionInvalidated = true;
    this.#terminal.resize(cols, rows);
  }

  setAuthoritativeCursor(x: number, y: number): void {
    const active = this.#terminal.buffer.active as unknown as {
      _buffer?: { x?: number; y?: number; _cols?: number; _rows?: number };
    };
    const buffer = active._buffer;
    if (
      !buffer ||
      typeof buffer.x !== "number" ||
      typeof buffer.y !== "number" ||
      buffer._cols !== this.#terminal.cols ||
      buffer._rows !== this.#terminal.rows
    )
      throw new Error("Unsupported @tmux-ide/xterm-headless 6.0.0 cursor adapter shape");
    // x === cols is parser state: the next printable character must wrap.
    // Only the published cursor is clamped to an addressable cell below.
    buffer.x = Math.max(0, Math.min(x, this.#terminal.cols));
    buffer.y = Math.max(0, Math.min(y, this.#terminal.rows - 1));
  }

  setAuthoritativeWraparound(enabled: boolean): void {
    const core = (
      this.#terminal as unknown as {
        _core: { coreService: { decPrivateModes: { wraparound: boolean } } };
      }
    )._core;
    core.coreService.decPrivateModes.wraparound = enabled;
  }

  requiresNativeReseed(): boolean {
    return this.#nativeReseedRequired;
  }

  #restoreCapturedAlternate(): void {
    if (this.#terminal.buffer.active.type === "normal") {
      type Line = { clone(): Line };
      const core = (
        this.#terminal as unknown as {
          _core: {
            buffers: {
              normal: { ybase: number; lines: { get(index: number): Line | undefined } };
              alt: { lines: { set(index: number, line: Line): void } };
              activateAltBuffer(): void;
            };
          };
        }
      )._core;
      const buffers = core.buffers;
      const lines = Array.from({ length: this.rows }, (_, row) => {
        const line = buffers.normal.lines.get(buffers.normal.ybase + row);
        if (!line || typeof line.clone !== "function")
          throw new Error("Unsupported xterm captured-buffer shape");
        return line.clone();
      });
      buffers.activateAltBuffer();
      for (let row = 0; row < lines.length; row++) buffers.alt.lines.set(row, lines[row]!);
    }
    // The normal buffer retains captured native history, but its visible grid
    // is not the saved shell. Returning to it requires a fresh native capture.
    this.#capturedAlternate = true;
  }

  setAuthoritativeModes(modes: MirrorObservedTerminalModes): void {
    this.#nativeModesObserved = true;
    if (modes.scrollOnClear !== undefined) {
      this.#scrollOnClear = modes.scrollOnClear;
      this.#terminal.options.tmuxScrollOnClear = modes.scrollOnClear;
    }
    if (modes.alternateScreen === true) this.#restoreCapturedAlternate();
    const core = (
      this.#terminal as unknown as {
        _core: {
          coreService: {
            decPrivateModes: {
              applicationCursorKeys: boolean;
              applicationKeypad: boolean;
              bracketedPasteMode: boolean;
              origin: boolean;
            };
            modes: { insertMode: boolean };
            isCursorHidden: boolean;
          };
          coreMouseService: { activeProtocol: string; activeEncoding: string };
        };
      }
    )._core;
    const service = core.coreService;
    if (modes.scrolling) {
      const { top, bottom, origin } = modes.scrolling;
      if (
        !Number.isSafeInteger(top) ||
        !Number.isSafeInteger(bottom) ||
        top < 0 ||
        top > bottom ||
        bottom >= this.rows
      )
        throw new RangeError("Native scrolling region is outside the interpreter grid");
      const buffer = (
        this.#terminal.buffer.active as unknown as {
          _buffer?: { scrollTop: number; scrollBottom: number };
        }
      )._buffer;
      if (
        !buffer ||
        typeof buffer.scrollTop !== "number" ||
        typeof buffer.scrollBottom !== "number"
      )
        throw new Error("Unsupported @tmux-ide/xterm-headless scrolling-region adapter shape");
      // Never replay DECSTBM/DECOM here: both commands move the cursor and can
      // corrupt the capture seam's pending-wrap or absolute cursor position.
      buffer.scrollTop = top;
      buffer.scrollBottom = bottom;
      service.decPrivateModes.origin = origin;
    }
    if (modes.applicationCursor !== undefined)
      service.decPrivateModes.applicationCursorKeys = modes.applicationCursor;
    if (modes.applicationKeypad !== undefined)
      service.decPrivateModes.applicationKeypad = modes.applicationKeypad;
    if (modes.insert !== undefined) service.modes.insertMode = modes.insert;
    if (modes.cursorVisible !== undefined) service.isCursorHidden = !modes.cursorVisible;
    if (modes.bracketedPaste !== undefined)
      service.decPrivateModes.bracketedPasteMode = modes.bracketedPaste;
    if (modes.mouseProtocol !== undefined) {
      const protocols = { none: "NONE", vt200: "VT200", drag: "DRAG", any: "ANY" };
      core.coreMouseService.activeProtocol = protocols[modes.mouseProtocol];
    }
    if (modes.mouseSgr !== undefined)
      core.coreMouseService.activeEncoding = modes.mouseSgr ? "SGR" : "DEFAULT";
    if (modes.mouseUtf8 !== undefined) this.#mouseUtf8 = modes.mouseUtf8;
  }

  modes(): TerminalReplicaModes {
    const core = (
      this.#terminal as unknown as {
        _core?: {
          coreService?: {
            decPrivateModes?: Record<string, boolean>;
            modes?: Record<string, boolean>;
          };
          coreMouseService?: { _activeProtocol?: string; _activeEncoding?: string };
        };
      }
    )._core;
    const dec = core?.coreService?.decPrivateModes ?? {};
    const modes = core?.coreService?.modes ?? {};
    const protocol = core?.coreMouseService?._activeProtocol?.toUpperCase();
    const encoding = core?.coreMouseService?._activeEncoding?.toUpperCase();
    return {
      alternateScreen: this.#terminal.buffer.active.type === "alternate",
      applicationCursor: dec.applicationCursorKeys === true,
      applicationKeypad: dec.applicationKeypad === true,
      bracketedPaste: dec.bracketedPasteMode === true,
      insert: modes.insertMode === true,
      origin: dec.origin === true,
      wraparound: dec.wraparound !== false,
      mouseTracking: protocol !== undefined && protocol !== "NONE",
      mouseProtocol:
        protocol === "X10"
          ? "x10"
          : protocol === "VT200"
            ? "vt200"
            : protocol === "DRAG"
              ? "drag"
              : protocol === "ANY"
                ? "any"
                : "none",
      mouseEncoding:
        encoding === "SGR"
          ? "sgr"
          : encoding === "SGR_PIXELS"
            ? "sgr-pixels"
            : encoding === "UTF8" || this.#mouseUtf8
              ? "utf8"
              : "default",
      synchronizedOutput: dec.synchronizedOutput === true,
    };
  }

  dirtyRange(): { start: number; end: number } | undefined {
    const tracker = (
      this.#terminal as unknown as {
        _core?: { _inputHandler?: { _dirtyRowTracker?: { start?: number; end?: number } } };
      }
    )._core?._inputHandler?._dirtyRowTracker;
    return typeof tracker?.start === "number" && typeof tracker.end === "number"
      ? { start: tracker.start, end: tracker.end }
      : undefined;
  }

  project(
    previous: TerminalReplicaSnapshot,
    dirty?: { start: number; end: number },
  ): TerminalInterpreterBackendProjection {
    const buffer = this.#terminal.buffer.active;
    const historyBuffer = this.#terminal.buffer.normal;
    // A newly constructed xterm and the interpreter's blank snapshot already
    // describe the same zero-history geometry. Requiring a prior projection
    // turns the first dirty write into an unnecessary full-grid walk.
    const ownsPrevious = this.#hasProjected || isCanonicalBlankSnapshot(previous);
    const geometryStable =
      ownsPrevious &&
      !this.#historyProjectionInvalidated &&
      !this.#bufferChangedSinceProjection &&
      historyBuffer.viewportY === this.#lastViewportY &&
      buffer.type === this.#lastBufferType &&
      previous.cols === this.#terminal.cols;
    const canReuseHistory = geometryStable && this.#scrollEpoch === this.#lastScrollEpoch;
    const stats = { fullWalks: dirty ? 0 : 1, gridRowsRead: 0, historyRowsRead: 0, cellsRead: 0 };
    let history: readonly TerminalReplicaRow[] = canReuseHistory ? previous.history : [];
    let historyDelta: TerminalInterpreterBackendProjection["historyDelta"] = null;
    const scrolls = this.#scrollEpoch - this.#lastScrollEpoch;
    const previousLength = previous.history.length;
    const nextLength = historyBuffer.viewportY;
    const incrementalHistory =
      !canReuseHistory &&
      !this.#historyProjectionInvalidated &&
      !this.#bufferChangedSinceProjection &&
      this.#lastBufferType === buffer.type &&
      previous.cols === this.#terminal.cols &&
      scrolls > 0;
    if (incrementalHistory) {
      // ED2 may collect ten percent of native history before appending.
      // A negative length delta is still an incremental trim/append when
      // no reset, resize, or buffer transition invalidated scroll accounting.
      const appended = nextLength - previousLength;
      const trim = Math.min(previousLength, Math.max(0, scrolls - appended));
      const retained = previousLength - trim;
      const nextHistory = sliceTerminalReplicaRows(previous.history, trim);
      for (let index = retained; index < nextLength; index += 1)
        nextHistory.push(
          this.#readRow(historyBuffer, index, this.#terminal.cols, "history", stats),
        );
      history = nextHistory;
      historyDelta = { trim, append: nextHistory.slice(retained) };
    } else if (!canReuseHistory && historyBuffer.viewportY > 0) {
      const nextHistory: TerminalReplicaRow[] = [];
      for (let index = 0; index < historyBuffer.viewportY; index += 1)
        nextHistory.push(
          this.#readRow(historyBuffer, index, this.#terminal.cols, "history", stats),
        );
      history = nextHistory;
    }
    const grid: TerminalReplicaRow[] = [];
    const canUseDirtyRange =
      dirty !== undefined && canReuseHistory && previous.rows === this.#terminal.rows;
    for (let row = 0; row < this.#terminal.rows; row += 1) {
      if (canUseDirtyRange && (row < dirty.start || row > dirty.end))
        grid.push(previous.grid[row]!);
      else
        grid.push(
          this.#readRow(buffer, buffer.viewportY + row, this.#terminal.cols, "grid", stats),
        );
    }
    this.#lastViewportY = historyBuffer.viewportY;
    this.#lastBufferType = buffer.type;
    this.#lastScrollEpoch = this.#scrollEpoch;
    this.#hasProjected = true;
    this.#bufferChangedSinceProjection = false;
    this.#historyProjectionInvalidated = false;
    return {
      cols: this.#terminal.cols,
      rows: this.#terminal.rows,
      grid,
      history,
      cursor: this.#cursorState(),
      modes: this.modes(),
      historyDelta,
      stats,
    };
  }

  dispose(): void {
    this.#terminal.dispose();
  }

  #cursorState(): TerminalReplicaSnapshot["cursor"] {
    const buffer = this.#terminal.buffer.active;
    const service = (
      this.#terminal as unknown as {
        _core?: {
          coreService?: {
            isCursorHidden?: boolean;
            decPrivateModes?: {
              cursorStyle?: "block" | "underline" | "bar";
              cursorBlink?: boolean;
            };
          };
        };
      }
    )._core?.coreService;
    return {
      x: Math.min(buffer.cursorX, this.#terminal.cols - 1),
      y: Math.min(buffer.cursorY, this.#terminal.rows - 1),
      hidden: service?.isCursorHidden === true,
      style: service?.decPrivateModes?.cursorStyle ?? this.#terminal.options.cursorStyle ?? "block",
      blink: service?.decPrivateModes?.cursorBlink ?? this.#terminal.options.cursorBlink ?? false,
    };
  }

  #readRow(
    buffer: Terminal["buffer"]["active"],
    index: number,
    cols: number,
    kind: "grid" | "history",
    stats: { gridRowsRead: number; historyRowsRead: number; cellsRead: number },
  ): TerminalReplicaRow {
    if (kind === "grid") stats.gridRowsRead += 1;
    else stats.historyRowsRead += 1;
    stats.cellsRead += cols;
    return projectRowCached(this.#rowCache, buffer, index, cols);
  }
}

function isCanonicalBlankSnapshot(snapshot: TerminalReplicaSnapshot): boolean {
  if (snapshot.history.length > 0 || snapshot.grid.length !== snapshot.rows) return false;
  return snapshot.grid.every(
    (row) =>
      !row.wrapped &&
      row.cells.length === snapshot.cols &&
      row.cells.every(
        (cell) =>
          (cell.grapheme || " ") === " " &&
          cell.width === 1 &&
          cell.attributes === 0 &&
          cell.foreground.kind === "default" &&
          cell.background.kind === "default",
      ),
  );
}

export function createXtermTerminalInterpreterBackend(
  options: TerminalInterpreterBackendFactoryOptions,
): TerminalInterpreterBackend {
  return new XtermTerminalInterpreterBackend(options);
}

function projectRowCached(
  cache: WeakMap<object, CachedRow>,
  buffer: Terminal["buffer"]["active"],
  index: number,
  cols: number,
): TerminalReplicaRow {
  const line = buffer.getLine(index);
  const cacheKey = (line as unknown as { _line?: object } | undefined)?._line ?? line;
  let signature: string | null = null;
  if (line && cacheKey) {
    const data = lineData(line);
    signature = data ? lineDataSignature(data) : null;
    const prior = cache.get(cacheKey);
    if (
      prior &&
      signature !== null &&
      prior.signature === signature &&
      prior.combined === lineCombinedSignature(line) &&
      prior.wrapped === line.isWrapped
    )
      return prior.row;
  }
  const cell = buffer.getNullCell();
  const builder = createProjectedTerminalReplicaRowBuilder();
  for (let column = 0; column < cols; column += 1) {
    line?.getCell(column, cell);
    // Compute the same clipped cell values before selecting trusted blanks.
    const grapheme = line && column + cell.getWidth() <= cols ? cell.getChars() : "";
    const width = line && column + cell.getWidth() <= cols ? (cell.getWidth() as 0 | 1 | 2) : 1;
    const foregroundKind = line ? cellColorKind(cell, "foreground") : "default";
    const foregroundValue = line ? cell.getFgColor() : 0;
    const backgroundKind = line ? cellColorKind(cell, "background") : "default";
    const backgroundValue = line ? cell.getBgColor() : 0;
    const attributes = line ? cellAttributes(cell) : 0;
    builder.append(
      grapheme,
      width,
      attributes,
      foregroundKind,
      foregroundValue,
      backgroundKind,
      backgroundValue,
    );
  }
  const row = builder.finish(line?.isWrapped ?? false);
  if (line && cacheKey && signature !== null)
    cache.set(cacheKey, {
      signature,
      combined: lineCombinedSignature(line),
      wrapped: line.isWrapped,
      row,
    });
  return row;
}

interface CachedRow {
  /** lineDataSignature of the line's words when `row` was projected from them. */
  readonly signature: string;
  readonly combined: string;
  readonly wrapped: boolean;
  readonly row: TerminalReplicaRow;
}

function lineData(line: object): Uint32Array | null {
  const data = (line as { _line?: { _data?: Uint32Array } })._line?._data;
  return data instanceof Uint32Array ? data : null;
}

function lineCombinedSignature(line: object): string {
  const combined = (line as { _line?: { _combined?: Record<string, string> } })._line?._combined;
  if (!combined) return "";
  return Object.keys(combined)
    .sort((left, right) => Number(left) - Number(right))
    .map((key) => `${key.length}:${key}${combined[key]!.length}:${combined[key]}`)
    .join(";");
}

const SIGNATURE_UNITS: number[] = [];

/**
 * An exact string form of a line's cell words (three per cell: content, fg,
 * bg), so a cached row costs a short string instead of a copy of the words.
 * Equal signatures mean equal words: the string is the cell count (two
 * units), the low 16 bits of every content word, then runs of cells sharing
 * the rest of their words as (length, content >>> 16, fg low, fg high, bg
 * low, bg high). The words can be decoded back from it, so no two different
 * lines share a signature. Null when the words do not form whole cells.
 */
export function lineDataSignature(data: Uint32Array): string | null {
  const cells = data.length / 3;
  if (!Number.isInteger(cells) || cells > 0xffff) return null;
  const units = SIGNATURE_UNITS;
  units.length = 0;
  units.push(cells & 0xffff, 0);
  for (let cell = 0; cell < cells; cell += 1) units.push(data[cell * 3]! & 0xffff);
  let cell = 0;
  while (cell < cells) {
    const high = data[cell * 3]! >>> 16;
    const fg = data[cell * 3 + 1]!;
    const bg = data[cell * 3 + 2]!;
    let end = cell + 1;
    while (
      end < cells &&
      data[end * 3]! >>> 16 === high &&
      data[end * 3 + 1] === fg &&
      data[end * 3 + 2] === bg
    )
      end += 1;
    units.push(end - cell, high, fg & 0xffff, fg >>> 16, bg & 0xffff, bg >>> 16);
    cell = end;
  }
  let signature = "";
  for (let start = 0; start < units.length; start += 8192)
    signature += String.fromCharCode.apply(null, units.slice(start, start + 8192));
  return signature;
}

function cellColorKind(
  cell: ReturnType<Terminal["buffer"]["active"]["getNullCell"]>,
  channel: "foreground" | "background",
): TerminalReplicaColor["kind"] {
  const rgb = channel === "foreground" ? cell.isFgRGB() : cell.isBgRGB();
  const palette = channel === "foreground" ? cell.isFgPalette() : cell.isBgPalette();
  if (rgb) return "rgb";
  if (palette) return "indexed";
  return "default";
}

function cellAttributes(cell: ReturnType<Terminal["buffer"]["active"]["getNullCell"]>): number {
  return (
    (cell.isBold() ? 1 : 0) |
    (cell.isDim() ? 2 : 0) |
    (cell.isItalic() ? 4 : 0) |
    (cell.isUnderline() ? 8 : 0) |
    (cell.isBlink() ? 16 : 0) |
    (cell.isInverse() ? 32 : 0) |
    (cell.isInvisible() ? 64 : 0) |
    (cell.isStrikethrough() ? 128 : 0)
  );
}

interface NativeImportCell {
  fg: number;
  bg: number;
  setFromCharData(data: [number, string, number, number]): void;
}
interface NativeImportLine {
  setCell(column: number, cell: NativeImportCell): void;
}
interface NativeImportBuffer {
  lines: { length: number; maxLength: number; push(line: NativeImportLine): void };
  getNullCell(): NativeImportCell;
  getBlankLine(attrs: undefined, wrapped: boolean): NativeImportLine;
  ybase: number;
  ydisp: number;
  x: number;
  y: number;
}
/** Inverse of this pinned adapter's cellColorKind/cellAttributes projection. */
function nativeImportAttributes(cell: TerminalReplicaCell): [number, number] {
  const color = (value: TerminalReplicaColor) =>
    value.kind === "default"
      ? 0
      : value.kind === "indexed"
        ? 0x02000000 | value.index
        : 0x03000000 | value.value;
  const a = cell.attributes;
  return [
    color(cell.foreground) |
      (a & 1 ? 0x08000000 : 0) |
      (a & 8 ? 0x10000000 : 0) |
      (a & 16 ? 0x20000000 : 0) |
      (a & 32 ? 0x04000000 : 0) |
      (a & 64 ? 0x40000000 : 0) |
      (a & 128 ? 0x80000000 : 0),
    color(cell.background) | (a & 2 ? 0x08000000 : 0) | (a & 4 ? 0x04000000 : 0),
  ];
}
