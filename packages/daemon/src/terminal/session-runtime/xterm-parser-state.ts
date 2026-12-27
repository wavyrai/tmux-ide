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
   * The cursor was saved while its position was unknown, and tmux does not
   * report a saved position: a later restore goes to the cursor of the capture.
   */
  readonly savedCursorMoved: boolean;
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
  savedX: number;
  savedY: number;
  savedCurAttrData: Attributes;
  savedCharset: unknown;
  tabs: Record<number, boolean>;
}
interface XtermParserCore {
  _inputHandler: { _curAttrData: Attributes; _parser: { currentState: number } };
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
    const old = from.buffers[name];
    const buffer = to.buffers[name];
    buffer.savedCurAttrData = attributes(old.savedCurAttrData);
    buffer.savedCharset = old.savedCharset;
    const moved = state.savedCursorMoved && buffer === to.buffers.active;
    buffer.savedX = moved ? buffer.x : old.savedX;
    // Kept as an absolute line; only its place on the screen carries over.
    buffer.savedY = buffer.ybase + (moved ? buffer.y : Math.max(0, old.savedY - old.ybase));
    if (state.tabs) buffer.tabs = Object.fromEntries(state.tabs.map((stop) => [stop, true]));
  }
  // Last: registering a link can free one that only the pen holds.
  to._inputHandler._curAttrData = attributes(from._inputHandler._curAttrData);
  const modes = to.coreService.decPrivateModes;
  const old = from.coreService.decPrivateModes;
  modes.cursorStyle = old.cursorStyle;
  modes.cursorBlink = old.cursorBlink;
  modes.synchronizedOutput = state.synchronizedOutput;
}
