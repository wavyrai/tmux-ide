import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Terminal as ForkTerminal } from "@tmux-ide/xterm-headless";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { TERMINAL_CONFORMANCE_FIXTURES } from "@tmux-ide/core";

const require = createRequire(import.meta.url);
const { Terminal: StockTerminal } = require("@xterm/headless-stock") as {
  Terminal: new (options: {
    cols: number;
    rows: number;
    scrollback: number;
    allowProposedApi: boolean;
  }) => StockTerminalShape;
};

interface StockTerminalShape {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: ForkTerminal["buffer"];
  readonly modes: ForkTerminal["modes"];
  readonly unicode: ForkTerminal["unicode"];
  loadAddon(addon: Unicode11Addon): void;
  write(data: string | Uint8Array, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
}

function write(
  terminal: Pick<StockTerminalShape, "write">,
  data: string | Uint8Array,
): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function snapshot(terminal: Pick<StockTerminalShape, "buffer" | "cols" | "modes" | "rows">) {
  const core = (
    terminal as unknown as {
      _core?: {
        coreService?: {
          isCursorHidden?: boolean;
          decPrivateModes?: Record<string, unknown>;
          modes?: Record<string, unknown>;
        };
      };
    }
  )._core?.coreService;
  const snapshotBuffer = (buffer: ForkTerminal["buffer"]["active"]) => {
    const cell = buffer.getNullCell();
    return {
      type: buffer.type,
      cursor: { x: buffer.cursorX, y: buffer.cursorY },
      viewportY: buffer.viewportY,
      baseY: buffer.baseY,
      length: buffer.length,
      lines: Array.from({ length: buffer.length }, (_, row) => {
        const line = buffer.getLine(row);
        return {
          wrapped: line?.isWrapped ?? false,
          cells: Array.from({ length: terminal.cols }, (_, column) => {
            line?.getCell(column, cell);
            return {
              chars: line ? cell.getChars() : "",
              code: line ? cell.getCode() : 0,
              width: line ? cell.getWidth() : 1,
              fg: line ? cell.getFgColor() : -1,
              bg: line ? cell.getBgColor() : -1,
              fgMode: line ? cell.getFgColorMode() : 0,
              bgMode: line ? cell.getBgColorMode() : 0,
              fgRgb: line ? cell.isFgRGB() : false,
              bgRgb: line ? cell.isBgRGB() : false,
              fgPalette: line ? cell.isFgPalette() : false,
              bgPalette: line ? cell.isBgPalette() : false,
              fgDefault: line ? cell.isFgDefault() : true,
              bgDefault: line ? cell.isBgDefault() : true,
              bold: line ? cell.isBold() : 0,
              dim: line ? cell.isDim() : 0,
              italic: line ? cell.isItalic() : 0,
              underline: line ? cell.isUnderline() : 0,
              blink: line ? cell.isBlink() : 0,
              inverse: line ? cell.isInverse() : 0,
              invisible: line ? cell.isInvisible() : 0,
              strikethrough: line ? cell.isStrikethrough() : 0,
              overline: line ? cell.isOverline() : 0,
              attributeDefault: line ? cell.isAttributeDefault() : true,
            };
          }),
        };
      }),
    };
  };
  return {
    cols: terminal.cols,
    rows: terminal.rows,
    cursorHidden: core?.isCursorHidden,
    activeBuffer: terminal.buffer.active.type,
    normal: snapshotBuffer(terminal.buffer.normal),
    alternate: snapshotBuffer(terminal.buffer.alternate),
    modes: terminal.modes,
    decPrivateModes: core?.decPrivateModes,
    ansiModes: core?.modes,
  };
}

describe("pinned xterm headless fork", () => {
  it("installs the vendored parser version and archive recorded in provenance", () => {
    const provenance = JSON.parse(
      readFileSync(new URL("./xterm-headless-provenance.json", import.meta.url), "utf8"),
    );
    const archive = readFileSync(new URL(`../../../${provenance.asset}`, import.meta.url));
    expect(createHash("sha256").update(archive).digest("hex")).toBe(provenance.assetSha256);
    expect(`sha512-${createHash("sha512").update(archive).digest("base64")}`).toBe(
      provenance.assetSri,
    );
    const installed = JSON.parse(
      readFileSync(
        resolve(dirname(require.resolve("@tmux-ide/xterm-headless")), "../package.json"),
        "utf8",
      ),
    );
    expect(installed.version).toBe(provenance.version);
    expect(installed.tmuxIdeSource).toEqual(provenance.source);
  });

  it("preserves one-column ASCII wrapping and pending-wrap cursor state", async () => {
    const terminal = new ForkTerminal({ cols: 1, rows: 4, allowProposedApi: true });
    try {
      expect(terminal.cols).toBe(1);
      await write(terminal, "AB");
      expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe("A");
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("B");
      expect(terminal.buffer.active.cursorX).toBe(1);
      await write(terminal, "C");
      expect(terminal.buffer.active.getLine(2)?.translateToString(true)).toBe("C");
    } finally {
      terminal.dispose();
    }
  });

  it("retains an oversized wide glyph together and accepts following ASCII", async () => {
    const terminal = new ForkTerminal({ cols: 1, rows: 4, allowProposedApi: true });
    try {
      await write(terminal, "界");
      const row = terminal.buffer.active.getLine(0)!;
      expect(row.getCell(0)?.getChars()).toBe("界");
      expect(row.getCell(0)?.getWidth()).toBe(2);
      expect(row.getCell(1)?.getWidth()).toBe(0);
      await write(terminal, "A");
      expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe("A");
    } finally {
      terminal.dispose();
    }
  });

  it("leaves one-column resize reflow to the native owner without hanging on wide history", async () => {
    const terminal = new ForkTerminal({ cols: 8, rows: 3, scrollback: 20, allowProposedApi: true });
    try {
      await write(terminal, "界界ABCD\r\n界EFGH\r\nI\r\nJ");
      for (const cols of [1, 8, 1, 3, 1]) {
        terminal.resize(cols, 3);
        expect(terminal.cols).toBe(cols);
      }
    } finally {
      terminal.dispose();
    }
  });

  it("admits exactly one prioritized idle write and leaves the next write asynchronous", async () => {
    const terminal = new ForkTerminal({ allowProposedApi: true });
    let first = false;
    terminal.prioritizeNextWrite();
    terminal.write("a", () => {
      first = true;
    });
    expect(first).toBe(true);

    let second = false;
    const completed = new Promise<void>((resolve) => {
      terminal.write("b", () => {
        second = true;
        resolve();
      });
    });
    expect(second).toBe(false);
    await completed;
    terminal.dispose();
  });

  it("is state-identical to stock xterm after every prioritized conformance chunk", async () => {
    for (const fixture of TERMINAL_CONFORMANCE_FIXTURES) {
      const options = {
        cols: fixture.cols,
        rows: fixture.rows,
        scrollback: 16,
        allowProposedApi: true,
      } as const;
      const fork = new ForkTerminal(options);
      const stock = new StockTerminal(options);
      fork.loadAddon(new Unicode11Addon());
      stock.loadAddon(new Unicode11Addon());
      fork.unicode.activeVersion = "11";
      stock.unicode.activeVersion = "11";
      for (const data of fixture.writes) {
        fork.prioritizeNextWrite();
        await Promise.all([write(fork, data), write(stock, data)]);
        expect(snapshot(fork), fixture.id).toEqual(snapshot(stock));
      }
      fork.dispose();
      stock.dispose();
    }
  });

  it("stays differential-identical for split UTF-8, resize, alt-screen, history and DEC sync", async () => {
    const options = { cols: 6, rows: 2, scrollback: 4, allowProposedApi: true } as const;
    const fork = new ForkTerminal(options);
    const stock = new StockTerminal(options);
    fork.loadAddon(new Unicode11Addon());
    stock.loadAddon(new Unicode11Addon());
    fork.unicode.activeVersion = "11";
    stock.unicode.activeVersion = "11";
    const operations: Array<
      { type: "write"; data: string | Uint8Array } | { type: "resize"; cols: number; rows: number }
    > = [
      { type: "write", data: Uint8Array.of(0xe7) },
      { type: "write", data: Uint8Array.of(0x95) },
      { type: "write", data: Uint8Array.of(0x8c) },
      { type: "resize", cols: 8, rows: 3 },
      { type: "write", data: "\u001b[?1049h" },
      { type: "write", data: "ALT" },
      { type: "write", data: "\u001b[?1049l" },
      { type: "write", data: "\r\n1\r\n2\r\n3\r\n4\r\n5" },
      { type: "write", data: "\u001b[?2026h" },
      { type: "write", data: "\u001b[31;53mSYNC\u001b[0m" },
      { type: "resize", cols: 7, rows: 2 },
      { type: "write", data: "\u001b[?2026l" },
    ];
    for (const operation of operations) {
      if (operation.type === "resize") {
        fork.resize(operation.cols, operation.rows);
        stock.resize(operation.cols, operation.rows);
      } else {
        fork.prioritizeNextWrite();
        await Promise.all([write(fork, operation.data), write(stock, operation.data)]);
      }
      expect(snapshot(fork)).toEqual(snapshot(stock));
    }
    fork.dispose();
    stock.dispose();
  });

  describe("OSC 8 links", () => {
    type Counted = { _size: number };
    type Core = {
      buffer: {
        markers: unknown[];
        lines: Record<"onInsertEmitter" | "onDeleteEmitter" | "onTrimEmitter", Counted> & {
          length: number;
        };
      };
      _oscLinkService: {
        _dataByLinkId: Map<number, { uri: string }>;
        getLinkData(id: number): { uri: string } | undefined;
      };
    };
    const open = (scrollback: number) => {
      const terminal = new ForkTerminal({
        cols: 20,
        rows: 4,
        scrollback,
        allowProposedApi: true,
        tmuxScrollRegionHistory: true,
      });
      return { terminal, core: (terminal as unknown as { _core: Core })._core };
    };
    const links = (count: number, from = 0, id = "") =>
      Array.from(
        { length: count },
        (_, n) => `\x1b]8;${id};http://x/${from + n}\x07${from + n}\x1b]8;;\x07`,
      ).join("\r\n");
    const uriAt = (core: Core, terminal: ForkTerminal, row: number) => {
      const cell = terminal.buffer.active.getLine(row)!.getCell(0) as unknown as {
        extended: { urlId: number };
      };
      return core._oscLinkService.getLinkData(cell.extended.urlId)?.uri;
    };

    it("held links add no work to a scroll, in a region or not", async () => {
      // A scroll's cost beyond the rows it moves is one call per listener.
      const listeners = async (count: number) => {
        const { terminal, core } = open(6_000);
        if (count > 0) await write(terminal, links(count));
        const { lines, markers } = core.buffer;
        expect(core._oscLinkService._dataByLinkId.size).toBe(count);
        const result = [
          markers.length,
          lines.onInsertEmitter._size,
          lines.onDeleteEmitter._size,
          lines.onTrimEmitter._size,
        ];
        terminal.dispose();
        return result;
      };
      expect(await listeners(5_000)).toEqual(await listeners(0));
    });

    it.each(["\x1b[2;4r\x1b[4;1H", "\x1b[1;3r\x1b[3;1H"])(
      "keep their URL when a region (%j) scrolls them into history",
      async (region) => {
        const { terminal, core } = open(100);
        await write(terminal, `${links(4)}${region}\r\n\r\n`);
        const found = Array.from({ length: terminal.buffer.active.length }, (_, row) =>
          uriAt(core, terminal, row),
        ).filter((uri) => uri !== undefined);
        expect(found.sort()).toEqual([0, 1, 2, 3].map((n) => `http://x/${n}`));
        terminal.dispose();
      },
    );

    it.each(["", "id=a"])("are freed once no cell has them (params %j)", async (id) => {
      const { terminal, core } = open(50);
      await write(terminal, links(20_000, 0, id));
      expect(core._oscLinkService._dataByLinkId.size).toBeLessThanOrEqual(1_024);
      const last = terminal.buffer.active.length - 1;
      expect(uriAt(core, terminal, last)).toBe("http://x/19999");
      expect(uriAt(core, terminal, 0)).toBe(`http://x/${19_999 - last}`);
      terminal.dispose();
    });
  });
});
