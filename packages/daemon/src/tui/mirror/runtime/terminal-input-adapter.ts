import {
  SESSION_RUNTIME_MAX_TERMINAL_INPUT_TEXT_CHARS,
  SessionRuntimeTerminalInputSchemaZ,
  type SessionRuntimeTerminalInput,
} from "@tmux-ide/contracts";

export interface OpenTuiKeyEvent {
  readonly name: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
  readonly sequence?: string;
  readonly super?: boolean;
}

const NAMED_KEY: Readonly<Record<string, string>> = Object.freeze({
  return: "Enter",
  enter: "Enter",
  backspace: "BSpace",
  tab: "Tab",
  escape: "Escape",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  pageup: "PgUp",
  pagedown: "PgDn",
  home: "Home",
  end: "End",
  delete: "DC",
  insert: "IC",
  space: "Space",
});

const CTRL_CONTROL_BYTE: Readonly<Record<string, string>> = Object.freeze({
  "@": "00",
  "`": "00",
  "[": "1b",
  "\\": "1c",
  "]": "1d",
  "^": "1e",
  _: "1f",
  "?": "7f",
});

function hasControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function terminalInputForOpenTuiKey(
  event: OpenTuiKeyEvent,
): SessionRuntimeTerminalInput | null {
  if (event.super) return null;
  const lower = event.name.toLowerCase();
  if (lower === "linefeed") {
    return SessionRuntimeTerminalInputSchemaZ.parse({
      kind: "bytes",
      data: event.meta ? "1b0a" : "0a",
    });
  }
  const bare =
    NAMED_KEY[lower] ??
    (/^f(?:[1-9]|1[0-2])$/iu.test(event.name) ? event.name.toUpperCase() : null);
  if (bare !== null) {
    // Shift+Tab must use tmux's BTab so it works in both plain (\e[Z) and
    // extended-keys CSI-u (\e[9;2u) modes; plain tmux collapses S-Tab to \t.
    const isBackTab = bare === "Tab" && event.shift;
    const prefix = `${event.ctrl ? "C-" : ""}${event.meta ? "M-" : ""}${
      event.shift && !isBackTab ? "S-" : ""
    }`;
    const key = `${prefix}${isBackTab ? "BTab" : bare}`;
    const parsed = SessionRuntimeTerminalInputSchemaZ.safeParse({ kind: "key", data: key });
    return parsed.success ? parsed.data : null;
  }
  if (event.ctrl) {
    const controlByte = CTRL_CONTROL_BYTE[event.name];
    if (controlByte !== undefined) {
      return SessionRuntimeTerminalInputSchemaZ.parse({
        kind: "bytes",
        data: `${event.meta ? "1b" : ""}${controlByte}`,
      });
    }
  }
  if (event.ctrl || event.meta) {
    if (/^[A-Za-z0-9]$/u.test(event.name)) {
      const prefix = `${event.ctrl ? "C-" : ""}${event.meta ? "M-" : ""}${event.shift ? "S-" : ""}`;
      const parsed = SessionRuntimeTerminalInputSchemaZ.safeParse({
        kind: "key",
        data: `${prefix}${lower}`,
      });
      return parsed.success ? parsed.data : null;
    }
    if (
      !event.ctrl &&
      event.meta &&
      Array.from(event.name).length === 1 &&
      !hasControlChar(event.name)
    ) {
      const hex = Buffer.from(`\u001b${event.name}`, "utf8").toString("hex");
      const parsed = SessionRuntimeTerminalInputSchemaZ.safeParse({ kind: "bytes", data: hex });
      return parsed.success ? parsed.data : null;
    }
    return null;
  }
  if (
    typeof event.sequence === "string" &&
    event.sequence.length > 0 &&
    !hasControlChar(event.sequence)
  ) {
    const parsed = SessionRuntimeTerminalInputSchemaZ.safeParse({
      kind: "text",
      data: event.sequence,
    });
    return parsed.success ? parsed.data : null;
  }
  if (Array.from(event.name).length !== 1 || hasControlChar(event.name)) return null;
  const data = event.shift ? event.name.toUpperCase() : event.name;
  return SessionRuntimeTerminalInputSchemaZ.parse({ kind: "text", data });
}

/** Preserve paste ordering and bracketed-paste semantics without an unbounded frame. */
export function terminalInputsForPaste(
  text: string,
  bracketedPaste: boolean,
): readonly SessionRuntimeTerminalInput[] {
  if (text.length === 0) return [];
  if (text.includes("\0")) throw new TypeError("terminal paste must not contain NUL");
  const framed = bracketedPaste ? `\u001b[200~${text}\u001b[201~` : text;
  const inputs: SessionRuntimeTerminalInput[] = [];
  for (let offset = 0; offset < framed.length; ) {
    let end = Math.min(offset + SESSION_RUNTIME_MAX_TERMINAL_INPUT_TEXT_CHARS, framed.length);
    // Messages can be encoded independently. Keep a supplementary code point
    // intact instead of relying on the receiver to rejoin its UTF-16 halves.
    const last = framed.charCodeAt(end - 1);
    const next = framed.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    inputs.push(
      SessionRuntimeTerminalInputSchemaZ.parse({
        kind: "text",
        data: framed.slice(offset, end),
      }),
    );
    offset = end;
  }
  return Object.freeze(inputs);
}
