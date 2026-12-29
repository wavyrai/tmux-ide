import { afterEach, expect, it, vi } from "vitest";
import { Terminal } from "@tmux-ide/xterm-headless";
import { inheritParserState, parserCore } from "./xterm-parser-state.ts";
import { XtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const STATE = {
  tabs: null,
  synchronizedOutput: false,
  savedCursorMoved: false,
  savedScreenCursorMoved: false,
};
const POISON = "POISON";

afterEach(() => void vi.restoreAllMocks());

it("keeps the pen's link when registering a saved cursor's link frees unused ones", async () => {
  const [from, to] = [0, 1].map(() => new Terminal({ allowProposedApi: true, cols: 20, rows: 4 }));
  const source = parserCore(from);
  const linked = (uri: string) => {
    const attributes = source._inputHandler._curAttrData.clone();
    attributes.extended = attributes.extended.clone();
    attributes.extended.urlId = source._oscLinkService.registerLink({ id: uri, uri });
    return attributes;
  };
  source.buffers.normal.savedCurAttrData = linked("http://saved.test");
  source._inputHandler._curAttrData = linked("http://pen.test");
  const target = parserCore(to);
  // A link counts as used by a cell or a saved cursor, never by the pen alone.
  const links = new Map<number, { id?: string; uri: string }>();
  let last = 0;
  target._oscLinkService = {
    getLinkData: (id) => links.get(id),
    registerLink(data) {
      const { normal, alt } = target.buffers;
      const used = [normal, alt].map((buffer) => buffer.savedCurAttrData.extended.urlId);
      for (const id of links.keys()) if (!used.includes(id)) links.delete(id);
      links.set((last += 1), data);
      return last;
    },
  };
  inheritParserState(source, target, STATE);
  const uri = (id: number) => links.get(id)?.uri;
  expect(uri(target.buffers.normal.savedCurAttrData.extended.urlId)).toBe("http://saved.test");
  expect(uri(target._inputHandler._curAttrData.extended.urlId)).toBe("http://pen.test");
  from!.dispose();
  to!.dispose();
});

it("does not trust the state of a parser that threw", async () => {
  const write = Terminal.prototype.write;
  vi.spyOn(Terminal.prototype, "write").mockImplementation(function (this: Terminal, data, done) {
    if (data === POISON) throw new TypeError("broken parser");
    write.call(this, data, done);
  });
  const [from, to] = [0, 1].map(
    () => new XtermTerminalInterpreterBackend({ cols: 20, rows: 4, scrollback: 10 }),
  );
  await from!.write("fine");
  expect(from!.parserAtGround()).toBe(true);
  await expect(from!.write(POISON)).rejects.toThrow("broken parser");
  expect(from!.parserAtGround()).toBe(false);
  expect(() => to!.inheritParserState(from!, STATE)).toThrow("broken parser");
  from!.dispose();
  to!.dispose();
});

it("does not underline text after a cursor restore that left a link open", async () => {
  const [from, to] = [0, 1].map(() => new Terminal({ allowProposedApi: true, cols: 20, rows: 4 }));
  const write = (terminal: Terminal, data: string) =>
    new Promise<void>((resolve) => terminal.write(data, resolve));
  // tmux and xterm both draw the text after the restore without the link.
  await write(from!, "\x1b7\x1b]8;;http://x.test\x1b\\ab\x1b8");
  inheritParserState(parserCore(from), parserCore(to), STATE);
  await write(from!, "cd");
  await write(to!, "cd");
  const underlined = [from, to].map((terminal) =>
    terminal!.buffer.active.getLine(0)!.getCell(0)!.isUnderline(),
  );
  expect(underlined).toEqual([0, 0]);
  from!.dispose();
  to!.dispose();
});

it("still draws a link whose address the parser has forgotten", async () => {
  const [from, to] = [0, 1].map(() => new Terminal({ allowProposedApi: true, cols: 20, rows: 4 }));
  const write = (terminal: Terminal, data: string) =>
    new Promise<void>((resolve) => terminal.write(data, resolve));
  await write(from!, "\x1b]8;;http://x.test\x1b\\ab");
  // xterm drops it with the last line that shows it.
  vi.spyOn(parserCore(from)._oscLinkService, "getLinkData").mockReturnValue(undefined);
  inheritParserState(parserCore(from), parserCore(to), STATE);
  await write(to!, "cd");
  expect(to!.buffer.active.getLine(0)!.getCell(0)!.isUnderline()).not.toBe(0);
  from!.dispose();
  to!.dispose();
});
