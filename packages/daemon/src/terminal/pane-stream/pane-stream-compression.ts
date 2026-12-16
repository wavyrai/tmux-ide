import { constants, deflateRawSync } from "node:zlib";
import type { DirectTerminalSocket } from "../attachments/direct-websocket.ts";

/**
 * #991: compression on SSH routes. A client that reaches the daemon through an
 * SSH forward asks for it in the pane-stream upgrade with
 * `X-Tmux-Ide-Compression: deflate-v1`; the daemon answers with the same
 * header in the 101 and from then on sends every data message as one binary
 * frame `[kind][body]`. Local clients never ask, so local streams are
 * unchanged, and so are old clients and old daemons (no ask, no answer).
 *
 * The body is raw deflate, sync-flushed, without its trailing `00 00 ff ff`.
 * Each message is deflated with the last {@link PANE_STREAM_COMPRESSION_WINDOW_BYTES}
 * of the plaintext before it as its dictionary, which is the history the
 * client's one streaming inflater already holds: the client inflates every
 * body as a continuation of the same stream.
 */
export const PANE_STREAM_COMPRESSION_HEADER = "x-tmux-ide-compression";
export const PANE_STREAM_COMPRESSION_DEFLATE_V1 = "deflate-v1";

export const PANE_STREAM_COMPRESSED_TEXT = 0x01;
export const PANE_STREAM_COMPRESSED_BINARY = 0x02;
/** A binary message sent as is, outside the deflate stream (graphics blobs). */
export const PANE_STREAM_STORED_BINARY = 0x82;

/** At most the inflater's 32 KiB window; more costs CPU for little gain. */
export const PANE_STREAM_COMPRESSION_WINDOW_BYTES = 16 * 1024;

const SYNC_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

/** True when one header asks for `deflate-v1` among its comma-separated tokens. */
export function paneStreamCompressionRequested(values: readonly string[]): boolean {
  if (values.length !== 1) return false;
  return values[0]!.split(",").some((token) => token.trim() === PANE_STREAM_COMPRESSION_DEFLATE_V1);
}

function isGraphicsBlob(bytes: Buffer): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x54 && // T
    bytes[1] === 0x47 && // G
    bytes[2] === 0x42 && // B
    (bytes[3] === 0x31 || bytes[3] === 0x32) // 1 | 2
  );
}

/** The encoder's half of the stream: one per connection, messages in send order. */
export class PaneStreamDeflater {
  #history: Buffer = Buffer.alloc(0);

  encode(data: string | Buffer, binary: boolean): Buffer {
    const raw = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (binary && isGraphicsBlob(raw)) {
      return Buffer.concat([Buffer.of(PANE_STREAM_STORED_BINARY), raw]);
    }
    const body = deflateRawSync(raw, {
      finishFlush: constants.Z_SYNC_FLUSH,
      ...(this.#history.byteLength > 0 ? { dictionary: this.#history } : {}),
    });
    const tail = body.byteLength >= 4 && body.subarray(-4).equals(SYNC_TAIL) ? 4 : 0;
    const history = Buffer.concat([this.#history, raw]);
    this.#history =
      history.byteLength > PANE_STREAM_COMPRESSION_WINDOW_BYTES
        ? Buffer.from(history.subarray(history.byteLength - PANE_STREAM_COMPRESSION_WINDOW_BYTES))
        : history;
    return Buffer.concat([
      Buffer.of(binary ? PANE_STREAM_COMPRESSED_BINARY : PANE_STREAM_COMPRESSED_TEXT),
      body.subarray(0, body.byteLength - tail),
    ]);
  }
}

type MessageListener = (
  data: string | Buffer | ArrayBuffer | readonly Buffer[],
  isBinary: boolean,
) => void;
type Forward = (event: string, listener: MessageListener | (() => void)) => unknown;

/**
 * The socket the pane stream binds to when compression was negotiated. It
 * reports `bufferedAmount` in plaintext bytes, mapped back from the wire's
 * compressed bytes in send order, so the stream's ledger, stall and pressure
 * rules keep the meaning they have on an uncompressed socket.
 */
export class CompressingPaneStreamSocket implements DirectTerminalSocket {
  readonly #inner: DirectTerminalSocket;
  readonly #deflater = new PaneStreamDeflater();
  /** Sent messages not yet drained from the wire, oldest first. */
  readonly #pending: { raw: number; wire: number }[] = [];
  #rawPending = 0;
  #wireSent = 0;
  #wireDrained = 0;

  constructor(inner: DirectTerminalSocket) {
    this.#inner = inner;
  }

  get readyState(): number {
    return this.#inner.readyState;
  }

  get bufferedAmount(): number {
    const buffered = this.#inner.bufferedAmount ?? 0;
    let drained = Math.max(0, this.#wireSent - buffered - this.#wireDrained);
    while (this.#pending.length > 0 && drained >= this.#pending[0]!.wire) {
      const head = this.#pending.shift()!;
      drained -= head.wire;
      this.#wireDrained += head.wire;
      this.#rawPending -= head.raw;
    }
    const head = this.#pending[0];
    if (!head || drained === 0) return this.#rawPending;
    return this.#rawPending - Math.floor((head.raw * drained) / head.wire);
  }

  send(data: string | Buffer, options?: { binary?: boolean }): void {
    const encoded = this.#deflater.encode(data, options?.binary === true);
    this.#inner.send(encoded, { binary: true });
    const raw = Buffer.byteLength(data);
    this.#pending.push({ raw, wire: encoded.byteLength });
    this.#rawPending += raw;
    this.#wireSent += encoded.byteLength;
  }

  close(code?: number, reason?: string): void {
    this.#inner.close(code, reason);
  }

  on(event: "message", listener: MessageListener): this;
  on(event: "close" | "error", listener: () => void): this;
  on(event: "message" | "close" | "error", listener: MessageListener | (() => void)): this {
    (this.#inner.on as Forward).call(this.#inner, event, listener);
    return this;
  }

  off(event: "message", listener: MessageListener): this;
  off(event: "close" | "error", listener: () => void): this;
  off(event: "message" | "close" | "error", listener: MessageListener | (() => void)): this {
    (this.#inner.off as Forward).call(this.#inner, event, listener);
    return this;
  }
}
