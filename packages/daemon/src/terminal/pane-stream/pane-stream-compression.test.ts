import { constants, createInflateRaw, type InflateRaw } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { DirectTerminalSocket } from "../attachments/direct-websocket.ts";
import {
  CompressingPaneStreamSocket,
  PANE_STREAM_COMPRESSED_BINARY,
  PANE_STREAM_COMPRESSED_TEXT,
  PANE_STREAM_COMPRESSION_WINDOW_BYTES,
  PANE_STREAM_STORED_BINARY,
  PaneStreamDeflater,
  paneStreamCompressionRequested,
} from "./pane-stream-compression.ts";

/** The client's half: one streaming inflater for the whole connection, as the app has. */
class StreamingInflater {
  readonly #inflate: InflateRaw = createInflateRaw();
  #out: Buffer[] = [];
  constructor() {
    this.#inflate.on("data", (chunk: Buffer) => this.#out.push(chunk));
  }
  async decode(frame: Buffer): Promise<{ binary: boolean; payload: Buffer }> {
    const kind = frame[0];
    if (kind === PANE_STREAM_STORED_BINARY) return { binary: true, payload: frame.subarray(1) };
    expect([PANE_STREAM_COMPRESSED_TEXT, PANE_STREAM_COMPRESSED_BINARY]).toContain(kind);
    this.#inflate.write(Buffer.concat([frame.subarray(1), Buffer.from([0, 0, 0xff, 0xff])]));
    await new Promise<void>((resolve) => this.#inflate.flush(constants.Z_SYNC_FLUSH, resolve));
    const payload = Buffer.concat(this.#out);
    this.#out = [];
    return { binary: kind === PANE_STREAM_COMPRESSED_BINARY, payload };
  }
}

function envelope(seq: number): string {
  return JSON.stringify({
    type: "terminal-delivery-envelope",
    pane: "%12",
    serverSeq: seq,
    transactionId: `8c1f0f62-9f1a-4b8e-9d1a-${String(seq).padStart(12, "0")}`,
    frame: "patch",
  });
}

function chunk(seq: number): Buffer {
  const header = Buffer.from(JSON.stringify({ pane: "%12", transactionId: "t", index: 0 }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.byteLength);
  const line = `line ${seq} `.padEnd(80, "x");
  const cells = Buffer.from(JSON.stringify([...line].map((c) => [c, 0, 0, 0])));
  return Buffer.concat([Buffer.from("TDC1"), length, header, cells]);
}

describe("pane-stream compression (#991)", () => {
  it("asks only for one header naming deflate-v1", () => {
    expect(paneStreamCompressionRequested([])).toBe(false);
    expect(paneStreamCompressionRequested(["deflate-v1"])).toBe(true);
    expect(paneStreamCompressionRequested(["zstd-v9, deflate-v1"])).toBe(true);
    expect(paneStreamCompressionRequested(["deflate-v2"])).toBe(false);
    expect(paneStreamCompressionRequested(["deflate-v1", "deflate-v1"])).toBe(false);
  });

  it("a streaming inflater decodes every message, text and binary, in order and byte for byte", async () => {
    const deflater = new PaneStreamDeflater();
    const inflater = new StreamingInflater();
    const sent: { binary: boolean; payload: Buffer }[] = [];
    // Past the window, so the history is trimmed and still matches the client's.
    for (let seq = 0; seq < 200; seq += 1) {
      sent.push({ binary: false, payload: Buffer.from(envelope(seq)) });
      sent.push({ binary: true, payload: chunk(seq) });
    }
    expect(sent.reduce((n, m) => n + m.payload.byteLength, 0)).toBeGreaterThan(
      4 * PANE_STREAM_COMPRESSION_WINDOW_BYTES,
    );
    let wire = 0;
    let raw = 0;
    for (const message of sent) {
      const frame = deflater.encode(
        message.binary ? message.payload : message.payload.toString("utf8"),
        message.binary,
      );
      wire += frame.byteLength;
      raw += message.payload.byteLength;
      expect(await inflater.decode(frame)).toEqual(message);
    }
    // A repeated stream compresses well past a stateless deflate (about 25%).
    expect(wire / raw).toBeLessThan(0.1);
  });

  it("sends graphics blobs stored, outside the deflate stream, which keeps going", async () => {
    const deflater = new PaneStreamDeflater();
    const inflater = new StreamingInflater();
    const blob = Buffer.concat([Buffer.from("TGB2"), Buffer.alloc(1024, 7)]);
    const before = deflater.encode(envelope(1), false);
    const stored = deflater.encode(blob, true);
    const after = deflater.encode(envelope(2), false);
    expect(stored[0]).toBe(PANE_STREAM_STORED_BINARY);
    expect(stored.subarray(1)).toEqual(blob);
    expect((await inflater.decode(before)).payload.toString()).toBe(envelope(1));
    expect(await inflater.decode(stored)).toEqual({ binary: true, payload: blob });
    expect((await inflater.decode(after)).payload.toString()).toBe(envelope(2));
  });

  it("reports bufferedAmount in plaintext bytes as the wire drains", () => {
    const writes: Buffer[] = [];
    let buffered = 0;
    const inner = {
      readyState: 1,
      get bufferedAmount() {
        return buffered;
      },
      send(data: Buffer) {
        writes.push(data);
        buffered += data.byteLength;
      },
      close() {},
      on() {
        return inner;
      },
      off() {
        return inner;
      },
    } as unknown as DirectTerminalSocket;
    const socket = new CompressingPaneStreamSocket(inner);
    const first = envelope(1);
    const second = chunk(2);
    socket.send(first, { binary: false });
    socket.send(second, { binary: true });
    const raw = Buffer.byteLength(first) + second.byteLength;
    expect(writes.every((w) => w[0] !== 0x7b)).toBe(true);
    expect(socket.bufferedAmount).toBe(raw);
    // The first message has left the wire: only the second counts.
    buffered -= writes[0]!.byteLength;
    expect(socket.bufferedAmount).toBe(second.byteLength);
    // Half of the second: half of its plaintext.
    buffered -= Math.floor(writes[1]!.byteLength / 2);
    const half = socket.bufferedAmount;
    expect(half).toBeLessThan(second.byteLength);
    expect(half).toBeGreaterThan(0);
    buffered = 0;
    expect(socket.bufferedAmount).toBe(0);
  });
});
