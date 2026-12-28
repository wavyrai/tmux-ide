/**
 * What xterm's parser remembers between two writes that a capture of the pane
 * does not say. A pane that skips to tmux's state builds a new parser from the
 * capture; the old one has seen every sequence that sets this, so the new one
 * takes it over. Version-pinned private fields, like the backend's other seams.
 */

export interface InheritedParserState {
  /** Tab stops tmux reported for the pane; null keeps the default ones. */
  readonly tabs: readonly number[] | null;
  readonly synchronizedOutput: boolean;
  /**
   * The cursor was saved while its position was unknown, and the capture does
   * not say where: a later restore goes to the cursor of the capture.
   */
  readonly savedCursorMoved: boolean;
  /** The same for the cursor that entering the alternate screen saved. */
  readonly savedScreenCursorMoved: boolean;
}

interface Attributes {
  fg: number;
  bg: number;
  extended: { urlId: number; clone(): Attributes["extended"] };
  clone(): Attributes;
}
interface ParserBuffer {
  x: number;
  y: number;
  ybase: number;
  /** What ESC 7 saved in the normal buffer, what entering the alternate screen saved in that. */
  savedCurAttrData: Attributes;
  tabs: Record<number, boolean>;
}
/** A saved place on the screen, which scrolling does not move. */
interface SavedCursor {
  x: number;
  y: number;
  charset?: unknown;
  origin?: boolean;
}
interface XtermParserCore {
  _inputHandler: {
    _curAttrData: Attributes;
    _parser: { currentState: number };
    tmuxSavedCursor: SavedCursor | undefined;
    tmuxSavedScreenCursor: SavedCursor | undefined;
  };
  _charsetService: { glevel: number; charset: unknown; _charsets: unknown[] };
  _oscLinkService: {
    getLinkData(id: number): { id?: string; uri: string } | undefined;
    registerLink(data: { id?: string; uri: string }): number;
  };
  buffers: { normal: ParserBuffer; alt: ParserBuffer; active: ParserBuffer };
  coreService: {
    isCursorHidden: boolean;
    decPrivateModes: {
      cursorStyle?: "block" | "underline" | "bar";
      cursorBlink?: boolean;
      synchronizedOutput: boolean;
      wraparound: boolean;
    };
  };
}

export function parserCore(terminal: unknown): XtermParserCore {
  return (terminal as { _core: XtermParserCore })._core;
}

/** True when the parser is outside every escape sequence. */
export function parserAtGround(core: XtermParserCore): boolean {
  return core._inputHandler._parser.currentState === 0;
}

export function inheritParserState(
  from: XtermParserCore,
  to: XtermParserCore,
  state: InheritedParserState,
): void {
  const attributes = (source: Attributes): Attributes => {
    const copy = source.clone();
    copy.extended = source.extended.clone();
    // The parser forgets an address once the text linked to it is gone, and
    // still draws the link. Whether it draws one is in the colours, not here:
    // restoring a cursor can leave a link open and undrawn.
    const link = copy.extended.urlId;
    if (link)
      copy.extended.urlId = to._oscLinkService.registerLink(
        from._oscLinkService.getLinkData(link) ?? { uri: "" },
      );
    return copy;
  };
  to._charsetService._charsets = [...from._charsetService._charsets];
  to._charsetService.glevel = from._charsetService.glevel;
  to._charsetService.charset = from._charsetService.charset;
  for (const name of ["normal", "alt"] as const) {
    const buffer = to.buffers[name];
    buffer.savedCurAttrData = attributes(from.buffers[name].savedCurAttrData);
    if (state.tabs) buffer.tabs = Object.fromEntries(state.tabs.map((stop) => [stop, true]));
  }
  const { x, y } = to.buffers.active;
  for (const [name, moved] of [
    ["tmuxSavedCursor", state.savedCursorMoved],
    ["tmuxSavedScreenCursor", state.savedScreenCursorMoved],
  ] as const) {
    const saved = from._inputHandler[name];
    to._inputHandler[name] = saved && { ...saved, ...(moved ? { x, y } : {}) };
  }
  // Last: registering a link can free one that only the pen holds.
  to._inputHandler._curAttrData = attributes(from._inputHandler._curAttrData);
  const modes = to.coreService.decPrivateModes;
  const old = from.coreService.decPrivateModes;
  modes.cursorStyle = old.cursorStyle;
  modes.cursorBlink = old.cursorBlink;
  modes.synchronizedOutput = state.synchronizedOutput;
}
