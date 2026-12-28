import { describe, expect, it } from "vitest";
import { MAX_UNFINISHED_BYTES, SkippedOutput } from "./skipped-output.ts";
import { createXtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
const text = (data: Uint8Array) => Buffer.from(data).toString("latin1");

/** Split at every place: the effects must not depend on tmux's chunking. */
function skipSplit(input: Uint8Array, at: number) {
  const output = new SkippedOutput();
  const kept = text(output.skip(input.subarray(0, at))) + text(output.skip(input.subarray(at)));
  return { output, kept };
}

describe("SkippedOutput", () => {
  it.each([
    ["clipboard, BEL", "a\x1b]52;c;aGk=\x07b", "\x1b]52;c;aGk=\x07"],
    ["clipboard, ST", "a\x1b]52;c;aGk=\x1b\\b", "\x1b]52;c;aGk=\x1b\\"],
    [
      "two clipboards in order",
      "\x1b]52;c;YQ==\x07x\x1b]52;c;Yg==\x07",
      "\x1b]52;c;YQ==\x07\x1b]52;c;Yg==\x07",
    ],
    [
      "only the renditions after a reset",
      "\x1b[31mé\x1b[0m漢\x1b[1mx\x1b[4m",
      "\x1b[0m\x1b[1m\x1b[4m",
    ],
    ["a reset without a parameter", "\x1b[31mx\x1b[mx", "\x1b[m"],
    ["cursor style, character set, save", "\x1b[5 q\x1b(0q\x1b7\x0e", "\x1b[5 q\x1b(0\x1b7\x0e"],
    ["no text, motion, erase or mode", "x\r\n\x1b[2J\x1b[5;5H\x1b[?1h\x1bM\x1b[3L", ""],
    ["an OSC cut off by another escape", "\x1b]0;t\x1b[7m", "\x1b]0;t\x1b\\\x1b[7m"],
  ])("keeps %s, wherever the output is split", (_name, input, kept) => {
    const data = bytes(input);
    for (let at = 0; at <= data.length; at += 1) {
      const result = skipSplit(data, at);
      // Renditions superseded within one piece are dropped; across pieces they stay.
      if (kept.includes("m")) expect(result.kept.endsWith(kept)).toBe(true);
      else expect(result.kept, `split at ${at}`).toBe(kept);
      expect(text(result.output.resume(bytes("!")))).toBe("!");
    }
  });

  it("gives the unfinished end to the next parser once, and only that", () => {
    for (const [input, open] of [
      ["abc\x1b[3", "\x1b[3"],
      ["abc\x1b", "\x1b"],
      ["\x1b]52;c;aG", "\x1b]52;c;aG"],
      ["\x1b]52;c;aGk=\x1b", "\x1b]52;c;aGk=\x1b"],
    ] as const) {
      const output = new SkippedOutput();
      expect(output.skip(bytes(input)).length).toBe(0);
      output.replaced();
      expect(text(output.resume(bytes("Z")))).toBe(`${open}Z`);
    }
    const output = new SkippedOutput();
    output.skip(bytes("漢").subarray(0, 2));
    output.replaced();
    expect(Buffer.from(output.resume(bytes("漢").subarray(2))).toString("utf8")).toBe("漢");
    expect(text(output.resume(bytes("x")))).toBe("x");
  });

  it("finishes in the old parser what it began, without repeating its start", async () => {
    const input = bytes("\x1b]52;c;aGVsbG8=\x07");
    for (let at = 1; at < input.length; at += 1) {
      const seen: string[] = [];
      const backend = createXtermTerminalInterpreterBackend({ cols: 20, rows: 4, scrollback: 10 });
      backend.registerOscHandler(52, (data) => (seen.push(data), true));
      const output = new SkippedOutput();
      await backend.write(input.subarray(0, at));
      output.observe(input.subarray(0, at), backend.parserAtGround!());
      const rest = output.skip(input.subarray(at));
      await backend.write(rest);
      expect(seen, `split at ${at}`).toEqual(["c;aGVsbG8="]);
      backend.dispose();
    }
  });

  it("gives a sequence the old parser began, whole, to the next one", () => {
    const output = new SkippedOutput();
    output.observe(bytes("x\x1b]52;c;aG"), false);
    expect(output.skip(bytes("Vs")).length).toBe(0);
    output.replaced();
    expect(text(output.resume(bytes("bG8=\x07")))).toBe("\x1b]52;c;aGVsbG8=\x07");
  });

  it("stays bounded for a sequence that never ends, and recovers at its end", () => {
    const output = new SkippedOutput();
    const piece = new Uint8Array(256 * 1024).fill(0x61);
    output.skip(bytes("\x1b]52;c;"));
    for (let sent = 0; sent < MAX_UNFINISHED_BYTES * 4; sent += piece.length)
      expect(output.skip(piece).length).toBe(0);
    // A parser that takes over here must still ignore the rest of it.
    output.replaced();
    const carried = output.resume(bytes("aaa\x07ok"));
    expect(carried.length).toBeLessThan(32);
    expect(text(carried)).toBe("\x1b]6975;aaa\x07ok");
    const again = new SkippedOutput();
    again.skip(bytes("\x1b]52;c;"));
    for (let sent = 0; sent < MAX_UNFINISHED_BYTES * 2; sent += piece.length) again.skip(piece);
    expect(text(again.skip(bytes("\x07\x1b]52;c;YQ==\x07")))).toContain("\x1b]52;c;YQ==\x07");
  });

  it("knows when a saved cursor's position is lost", () => {
    const output = new SkippedOutput();
    output.skip(bytes("x"));
    expect(output.savedCursorMoved).toBe(false);
    output.skip(bytes("\x1b7"));
    expect([output.savedCursorMoved, output.savedScreenCursorMoved]).toEqual([true, false]);
    output.replaced();
    expect(output.savedCursorMoved).toBe(false);
    output.skip(bytes("\x1b[?1049h"));
    expect([output.savedCursorMoved, output.savedScreenCursorMoved]).toEqual([false, true]);
    output.replaced();
    expect(output.savedScreenCursorMoved).toBe(false);
  });
});
