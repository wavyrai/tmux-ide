import {
  isNativeBootstrapCapture,
  type NativeGridCapture,
  type NativeGridCaptureRow,
  type NativeHistoryPiece,
} from "../mirror/native-grid-capture.ts";
import { projectNativeGridRow } from "../mirror/native-grid-projection.ts";
import type { MirrorObservedTerminalModes } from "../mirror/events.ts";
import { Terminal } from "@tmux-ide/xterm-headless";
import { withXtermErrors } from "./xterm-unexpected-error.ts";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import type {
  TerminalReplicaCell,
  TerminalReplicaColor,
  TerminalReplicaModes,
  TerminalReplicaRow,
  TerminalReplicaSnapshot,
} from "@tmux-ide/contracts";
import { PackedRowArena, sliceTerminalReplicaRows } from "@tmux-ide/core";
import { wholeHistory, type HistoryAppend, type PreparedHistory } from "./prepared-history.ts";
import { projectXtermRow, type CachedRow } from "./xterm-row-projection.ts";
import {
  DAEMON_HISTORY_ROW_CAP,
  type TerminalInterpreterBackend,
  type TerminalInterpreterBackendFactoryOptions,
  type TerminalInterpreterBackendProjection,
} from "./terminal-interpreter-backend.ts";

/** Only this file depends on the pinned xterm; the row reader takes its type from here. */
import {
  inheritParserState,
  parserAtGround,
  type InheritedParserState,
  parserCore,
} from "./xterm-parser-state.ts";

export type XtermBuffer = Terminal["buffer"]["active"];

/** Fewer appended rows than this are read with the commit: they cost well under 1 ms. */
const PREPARE_HISTORY_MIN_ROWS = 256;

/** Pinned xterm 6 adapter and the rollback oracle for native backends. */
export class XtermTerminalInterpreterBackend implements TerminalInterpreterBackend {
  readonly kind = "xterm";
  readonly #terminal: Terminal;
  /** Rows projected cell by cell; a packed row is found by its position instead. */
  readonly #rowCache = new WeakMap<object, CachedRow>();
  #prepared: PreparedHistory | null = null;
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
  #historyProjectionInvalidated = false;
  #scrollOnClear: boolean | undefined;
  /** #873: tmux history rows older than the oldest row held (see omittedHistory). */
  #omittedHistory = 0;
  /** The first exception from parsing or a parser event; this parser's state is then unknown. */
  #failure: { readonly error: unknown } | null = null;
  #writesWaiting = 0;
  #prioritizeNextWrite = false;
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
      tmuxScrollRegionHistory: true,
      // It would print parser state to the daemon's log for every malformed byte.
      logLevel: "off",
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
      return false;
    });
    // Read once: this runs for every line a flood prints, and the getter walks
    // xterm's options each time.
    const buffers = this.#terminal.buffer;
    this.#terminal.onScroll(() => {
      // tmux retains normal history while alternate rows scroll independently.
      // Neither captured nor live alternate scrolling may trim that history.
      if (buffers.active.type !== "normal") return;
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
    // At the row cap every scroll counts one more row; xterm's option setter
    // notifies its listeners even for the same value.
    const changed = count > 0 !== this.#omittedHistory > 0;
    this.#omittedHistory = count;
    if (changed)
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

  /**
   * Calls into xterm; throws what the call or an event listener in it threw.
   * After that this parser's state is unknown, and every later call throws it.
   */
  #call<T>(call: () => T): T {
    if (this.#failure) throw this.#failure.error;
    const fail = (error: unknown) => {
      this.#failure ??= { error };
    };
    let result: T | undefined;
    try {
      result = withXtermErrors(fail, call);
    } catch (error) {
      fail(error);
    }
    // #failure is set by `fail`, which control flow analysis does not see.
    const failure = this.#failure as { readonly error: unknown } | null;
    if (failure) throw failure.error;
    return result as T;
  }

  /**
   * Rejects when the parser throws. xterm parses a write on a timer of its own,
   * where an exception ends the daemon and the write never settles; so the wait
   * is here, and xterm parses inside this call.
   */
  write(data: Uint8Array | string): Promise<void> {
    const now = this.#prioritizeNextWrite && this.#writesWaiting === 0;
    this.#prioritizeNextWrite = false;
    this.#writesWaiting += 1;
    return new Promise((resolve, reject) => {
      const parse = () => {
        this.#writesWaiting -= 1;
        let parsed = false;
        try {
          this.#call(() => {
            this.#terminal.prioritizeNextWrite();
            this.#terminal.write(data, () => (parsed = true));
          });
          if (!parsed) throw new Error("The terminal parser did not finish a write");
          resolve();
        } catch (error) {
          reject(error);
        }
      };
      if (now) parse();
      else setTimeout(parse);
    });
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
    return this.#call(() => this.#importNativeGrid(snapshot));
  }

  #importNativeGrid(snapshot: NativeGridCapture): boolean {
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
    return this.#call(() => this.#prependNativeHistory(piece));
  }

  #prependNativeHistory(piece: NativeHistoryPiece): boolean {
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
    this.#prioritizeNextWrite = true;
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
    this.#call(() => this.#terminal.resize(cols, rows));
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

  parserAtGround(): boolean {
    return !this.#failure && parserAtGround(parserCore(this.#terminal));
  }

  inheritParserState(from: TerminalInterpreterBackend, state: InheritedParserState): void {
    if (!(from instanceof XtermTerminalInterpreterBackend)) return;
    // After a throw the parser's state is unknown.
    if (from.#failure) throw from.#failure.error;
    inheritParserState(parserCore(from.#terminal), parserCore(this.#terminal), state);
  }

  setHistorySize(size: number): void {
    this.#setOmittedHistory(Math.max(0, size - (this.#normalBuffer()?.ybase ?? size)));
  }

  setAuthoritativeWraparound(enabled: boolean): void {
    parserCore(this.#terminal).coreService.decPrivateModes.wraparound = enabled;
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
    this.#call(() => this.#setAuthoritativeModes(modes));
  }

  #setAuthoritativeModes(modes: MirrorObservedTerminalModes): void {
    // A tmux that does not report the option is older than it (before 3.3), and
    // always moves a cleared screen into history.
    this.#scrollOnClear = modes.scrollOnClear ?? this.#scrollOnClear ?? true;
    this.#terminal.options.tmuxScrollOnClear = this.#scrollOnClear;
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

  /**
   * The rows that joined history since the last projection, when its scroll
   * accounting proves them: then nothing older needs to be read again. ED2 may
   * collect ten percent of native history before appending, so a negative
   * length delta is still an incremental trim and append when no reset, resize
   * or buffer transition came between.
   */
  #historyAppend(previous: TerminalReplicaSnapshot): HistoryAppend | null {
    const scrolls = this.#scrollEpoch - this.#lastScrollEpoch;
    if (
      this.#historyProjectionInvalidated ||
      this.#bufferChangedSinceProjection ||
      this.#lastBufferType !== this.#terminal.buffer.active.type ||
      previous.cols !== this.#terminal.cols ||
      scrolls <= 0
    )
      return null;
    const previousLength = previous.history.length;
    const nextLength = this.#terminal.buffer.normal.viewportY;
    const appended = nextLength - previousLength;
    const trim = Math.min(previousLength, Math.max(0, scrolls - appended));
    return { trim, retained: previousLength - trim, nextLength };
  }

  #preparedFor(
    prepared: PreparedHistory,
    previous: TerminalReplicaSnapshot,
    append: HistoryAppend,
  ): boolean {
    return (
      prepared.previous === previous &&
      prepared.scrollEpoch === this.#scrollEpoch &&
      prepared.retained === append.retained &&
      prepared.nextLength === append.nextLength
    );
  }

  /**
   * Reads the next `count` rows that project(previous) will append to history,
   * or of the whole history before the first projection, so a large commit can
   * be spread over turns. The caller must not write to or resize this backend
   * before that project call; if it does, the rows read here are not used.
   * False once no rows are left.
   */
  prepareHistory(previous: TerminalReplicaSnapshot, count: number): boolean {
    const append = this.#hasProjected
      ? this.#historyAppend(previous)
      : wholeHistory(previous, this.#terminal.buffer.normal.viewportY);
    if (!append) return false;
    const total = append.nextLength - append.retained;
    let prepared = this.#prepared;
    if (!prepared || !this.#preparedFor(prepared, previous, append)) {
      if (total <= PREPARE_HISTORY_MIN_ROWS) return false;
      prepared = this.#prepared = {
        previous,
        scrollEpoch: this.#scrollEpoch,
        retained: append.retained,
        nextLength: append.nextLength,
        arena: this.#arenaFor(total),
        rows: [],
      };
    }
    const stats = { gridRowsRead: 0, historyRowsRead: 0, cellsRead: 0 };
    const end = Math.min(total, prepared.rows.length + count);
    for (let index = prepared.rows.length; index < end; index += 1)
      prepared.rows.push(
        this.#readRow(
          this.#terminal.buffer.normal,
          append.retained + index,
          this.#terminal.cols,
          "history",
          stats,
          this.#hasProjected
            ? previous.grid[index]
            : previous.history[index + previous.history.length - total],
          prepared.arena,
        ),
      );
    return end < total;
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
    const appendable = canReuseHistory ? null : this.#historyAppend(previous);
    const prepared = this.#prepared;
    this.#prepared = null;
    if (appendable) {
      const { trim, retained, nextLength } = appendable;
      const nextHistory = sliceTerminalReplicaRows(previous.history, trim);
      if (prepared && this.#preparedFor(prepared, previous, appendable)) {
        for (const row of prepared.rows) nextHistory.push(row);
        stats.historyRowsRead += prepared.rows.length;
        stats.cellsRead += prepared.rows.length * this.#terminal.cols;
      }
      const arena = this.#arenaFor(nextLength - nextHistory.length);
      for (let index = nextHistory.length; index < nextLength; index += 1)
        nextHistory.push(
          this.#readRow(
            historyBuffer,
            index,
            this.#terminal.cols,
            "history",
            stats,
            // The first rows to join history were the top of the screen.
            previous.grid[index - retained],
            arena,
          ),
        );
      history = nextHistory;
      historyDelta = { trim, append: nextHistory.slice(retained) };
    } else if (!canReuseHistory && historyBuffer.viewportY > 0) {
      const whole = wholeHistory(previous, historyBuffer.viewportY);
      const ready = !this.#hasProjected && prepared && this.#preparedFor(prepared, previous, whole);
      const nextHistory = ready ? prepared.rows : [];
      stats.historyRowsRead += nextHistory.length;
      stats.cellsRead += nextHistory.length * this.#terminal.cols;
      const arena = this.#arenaFor(historyBuffer.viewportY - nextHistory.length);
      // Rows prepended by the backfill, or trimmed, moved the others by as many.
      const moved = historyBuffer.viewportY - previous.history.length;
      for (let index = nextHistory.length; index < historyBuffer.viewportY; index += 1)
        nextHistory.push(
          this.#readRow(
            historyBuffer,
            index,
            this.#terminal.cols,
            "history",
            stats,
            previous.history[index - moved],
            arena,
          ),
        );
      history = nextHistory;
    }
    const grid: TerminalReplicaRow[] = [];
    const scrolled = appendable ? appendable.nextLength - appendable.retained : 0;
    const canUseDirtyRange =
      dirty !== undefined && canReuseHistory && previous.rows === this.#terminal.rows;
    for (let row = 0; row < this.#terminal.rows; row += 1) {
      if (canUseDirtyRange && (row < dirty.start || row > dirty.end))
        grid.push(previous.grid[row]!);
      else
        grid.push(
          this.#readRow(
            buffer,
            buffer.viewportY + row,
            this.#terminal.cols,
            "grid",
            stats,
            previous.grid[row + scrolled],
          ),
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
    const service = parserCore(this.#terminal).coreService;
    return {
      x: Math.min(buffer.cursorX, this.#terminal.cols - 1),
      y: Math.min(buffer.cursorY, this.#terminal.rows - 1),
      hidden: service.isCursorHidden,
      style: service.decPrivateModes.cursorStyle ?? this.#terminal.options.cursorStyle ?? "block",
      blink: service.decPrivateModes.cursorBlink ?? this.#terminal.options.cursorBlink ?? false,
    };
  }

  #readRow(
    buffer: Terminal["buffer"]["active"],
    index: number,
    cols: number,
    kind: "grid" | "history",
    stats: { gridRowsRead: number; historyRowsRead: number; cellsRead: number },
    /** The row that was probably read from this line last time. */
    candidate?: TerminalReplicaRow,
    arena?: PackedRowArena,
  ): TerminalReplicaRow {
    if (kind === "grid") stats.gridRowsRead += 1;
    else stats.historyRowsRead += 1;
    stats.cellsRead += cols;
    return projectXtermRow(this.#rowCache, buffer, index, cols, candidate, arena);
  }

  /** Shared storage for a batch of history rows: they are also dropped together. */
  #arenaFor(rows: number): PackedRowArena | undefined {
    return rows >= 64 ? new PackedRowArena(rows * this.#terminal.cols * 3) : undefined;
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
