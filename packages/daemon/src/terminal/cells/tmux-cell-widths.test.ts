import { describe, expect, it, vi } from "vitest";
import { guessedCellWidth, TmuxCellWidths } from "./tmux-cell-widths.ts";

/** A tmux that answers like `own`, and like the table for everything else. */
function server(own: Record<number, number> = {}, selector = "1") {
  const commands: string[] = [];
  const send = vi.fn(async (command: string) => {
    commands.push(command);
    return [
      command
        .replace(/^display-message -p '|'$/gu, "")
        .replace(/#\{w:#\{l:(.+?)\}\}/gu, (_all, char: string) => {
          const code = char.codePointAt(0)!;
          return String(own[code] ?? guessedCellWidth(code));
        })
        .replace("#{variation-selector-always-wide}", selector),
    ];
  });
  return { send, commands };
}
const settled = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
};
const GOOSE = 0x1fabf;
const WARNING = 0x26a0;

describe("tmux cell widths", () => {
  it("knows the widths tmux has by default", () => {
    const widths = (text: string) => [...text].map((c) => guessedCellWidth(c.codePointAt(0)!));
    expect(widths("é⚠漢🪿🫩\u0301\u200d\ufe0f\u{e0100}\ue0b0🇳☝")).toEqual([
      1, 1, 2, 2, 2, 0, 0, 0, 0, 1, 1, 2,
    ]);
  });

  it("asks tmux once about a character, and never about plain text", async () => {
    const tmux = server();
    const widths = new TmuxCellWidths();
    widths.connected("1", "1", tmux.send);
    const corrected = vi.fn();
    const pane = widths.reader(corrected);
    pane.width(0x7f);
    await settled();
    expect(tmux.commands).toEqual([]);
    for (let i = 0; i < 3; i++) [GOOSE, WARNING].forEach((code) => pane.width(code));
    await settled();
    pane.width(GOOSE);
    widths.reader(vi.fn()).width(GOOSE);
    await settled();
    expect(tmux.commands).toEqual([
      "display-message -p '#{w:#{l:🪿}} #{w:#{l:⚠}} #{variation-selector-always-wide}'",
    ]);
    expect(corrected).not.toHaveBeenCalled();
  });

  it("takes tmux's answer and tells only the panes that printed the character", async () => {
    const widths = new TmuxCellWidths();
    widths.connected("1", "1", server({ [GOOSE]: 1 }).send);
    const [printed, closed, other] = [vi.fn(), vi.fn(), vi.fn()];
    const pane = widths.reader(printed);
    const gone = widths.reader(closed);
    expect(pane.width(GOOSE)).toBe(2);
    gone.width(GOOSE);
    gone.close();
    widths.reader(other).width(WARNING);
    await settled();
    expect(pane.width(GOOSE)).toBe(1);
    expect([printed, closed, other].map((fn) => fn.mock.calls.length)).toEqual([1, 0, 0]);
  });

  it("has the selector option before a pane prints anything", () => {
    const widths = new TmuxCellWidths();
    widths.connected("1", "0", server({}, "0").send);
    expect(widths.reader(vi.fn()).selectorAlwaysWide).toBe(false);
  });

  it("asks again on a new connection, and forgets another server's answers", async () => {
    const widths = new TmuxCellWidths();
    const first = widths.connected("1", "1", server({ [GOOSE]: 1 }).send);
    const pane = widths.reader(vi.fn());
    pane.width(GOOSE);
    await settled();
    first.disconnected();
    const same = server();
    widths.connected("1", "1", same.send);
    expect(pane.width(GOOSE)).toBe(1);
    await settled();
    expect(pane.width(GOOSE)).toBe(2);
    widths.connected("2", "1", server({ [GOOSE]: 1 }).send);
    expect(pane.width(GOOSE)).toBe(2);
    await settled();
    expect(pane.width(GOOSE)).toBe(1);
  });

  it("keeps its table when a connection fails, and asks the next one", async () => {
    const widths = new TmuxCellWidths();
    const failing = vi.fn(async () => Promise.reject(new Error("closed")));
    widths.connected("1", "1", failing);
    const pane = widths.reader(vi.fn());
    expect(pane.width(GOOSE)).toBe(2);
    await settled();
    const calls = failing.mock.calls.length;
    pane.width(WARNING);
    await settled();
    expect(failing.mock.calls.length).toBe(calls);
    widths.connected("1", "1", server({ [GOOSE]: 1 }).send);
    await settled();
    expect(pane.width(GOOSE)).toBe(1);
  });

  it("marks a width as known only after an answer of this server", async () => {
    const widths = new TmuxCellWidths();
    const pane = widths.reader(vi.fn());
    const known = () => [GOOSE, WARNING].map((code) => pane.known![code]);
    expect(known()).toEqual([2, 1]);
    widths.connected("1", "1", server({ [GOOSE]: 1 }).send);
    pane.width(GOOSE);
    await settled();
    expect(known()).toEqual([1 | 4, 1]);
    widths.connected("1", "1", server().send);
    expect(known()).toEqual([1, 1]);
    widths.connected("2", "1", server().send);
    expect(known()).toEqual([2, 1]);
  });

  it("holds a bounded number of characters, whatever a program prints", async () => {
    const widths = new TmuxCellWidths();
    const pane = widths.reader(vi.fn());
    const printAll = () => {
      for (let code = 0xa0; code < 0x110000; code++) pane.width(code);
    };
    printAll();
    expect(widths.held().waiting).toBe(4096);
    widths.connected("1", "1", server().send);
    for (let round = 0; round < 4; round++) {
      await vi.waitFor(() => expect(widths.held().waiting).toBe(0));
      printAll();
    }
    // The planes past the table: private use, where icon fonts live.
    for (let start = 0xf0000; start < 0xf4000; start += 0x800) {
      await vi.waitFor(() => expect(widths.held().waiting).toBe(0));
      for (let code = start; code < start + 0x800; code++) pane.width(code);
    }
    await vi.waitFor(() => expect(widths.held().waiting).toBe(0));
    expect(widths.held().beyondTable).toBe(8192);
  });

  it("drops the answer of a server that was replaced meanwhile", async () => {
    const widths = new TmuxCellWidths();
    let answer!: (lines: string[]) => void;
    widths.connected("1", "1", () => new Promise((resolve) => (answer = resolve)));
    const corrected = vi.fn();
    const pane = widths.reader(corrected);
    pane.width(GOOSE);
    await settled();
    const next = server();
    widths.connected("2", "1", next.send);
    answer(["1 1"]);
    await settled();
    expect(pane.width(GOOSE)).toBe(2);
    expect(corrected).not.toHaveBeenCalled();
    expect(next.commands).toHaveLength(1);
  });

  it("follows the selector option when it changed since the connection opened", async () => {
    const widths = new TmuxCellWidths();
    widths.connected("1", "1", server({}, "0").send);
    const corrected = vi.fn();
    const pane = widths.reader(corrected);
    expect(pane.selectorAlwaysWide).toBe(true);
    pane.width(0xfe0f);
    await settled();
    expect(pane.selectorAlwaysWide).toBe(false);
    expect(corrected).toHaveBeenCalledTimes(1);
  });

  it("asks once about a character past the table, and follows the answer", async () => {
    const tmux = server({ 0xf0001: 2 });
    const widths = new TmuxCellWidths();
    widths.connected("1", "1", tmux.send);
    const pane = widths.reader(vi.fn());
    expect(pane.width(0xf0001)).toBe(1);
    await settled();
    expect(pane.width(0xf0001)).toBe(2);
    await settled();
    expect(tmux.commands).toHaveLength(1);
  });

  it("asks only over a connection that is still open", async () => {
    const [closed, open] = [server(), server()];
    const widths = new TmuxCellWidths();
    const first = widths.connected("1", "1", closed.send);
    widths.connected("1", "1", open.send);
    first.disconnected();
    widths.reader(vi.fn()).width(GOOSE);
    await settled();
    expect([closed.commands.length, open.commands.length]).toEqual([0, 1]);
  });

  it("does not ask for a pane that closed", async () => {
    const tmux = server();
    const widths = new TmuxCellWidths();
    const pane = widths.reader(vi.fn());
    pane.width(GOOSE);
    pane.close();
    expect(widths.held().waiting).toBe(0);
    widths.connected("1", "1", tmux.send);
    await settled();
    expect(tmux.commands).toEqual([]);
  });

  it("keeps its width when tmux's answer is no width", async () => {
    const widths = new TmuxCellWidths();
    widths.connected("1", "1", async () => [" 1 1"]);
    const corrected = vi.fn();
    const pane = widths.reader(corrected);
    pane.width(GOOSE);
    pane.width(WARNING);
    await settled();
    expect([pane.width(GOOSE), pane.width(WARNING)]).toEqual([2, 1]);
    expect(corrected).not.toHaveBeenCalled();
  });
});
