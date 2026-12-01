import type { Readable, Writable } from "node:stream";
import { z } from "zod";

/** Newline-delimited JSON-RPC 2.0 over a pair of streams (the ACP stdio framing). */

const idSchema = z.union([z.number(), z.string()]);
type RpcId = z.infer<typeof idSchema>;

const incomingSchema = z.union([
  z.object({
    id: idSchema,
    method: z.string(),
    params: z.unknown().optional(),
  }),
  z.object({
    method: z.string(),
    params: z.unknown().optional(),
  }),
  z.object({
    id: idSchema,
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
      .optional(),
  }),
]);

/** 32 Mi code units: far above any real ACP message, far below the daemon's memory. */
export const DEFAULT_MAX_LINE_CHARS = 32 * 1024 * 1024;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export class JsonRpcClosedError extends Error {
  constructor() {
    super("JSON-RPC connection closed");
    this.name = "JsonRpcClosedError";
  }
}

/**
 * `null` means the method is unknown; the peer gets -32601. `deferred` means
 * the handler answers later itself with `respond(id, …)`, so the answer is
 * written at a known point in the outgoing order.
 */
export type RequestOutcome = { readonly result: unknown } | { readonly deferred: true } | null;
export type { RpcId };

export interface JsonRpcConnectionOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly onNotification: (method: string, params: unknown) => void;
  readonly onRequest: (method: string, params: unknown, id: RpcId) => Promise<RequestOutcome>;
  readonly onMalformed?: (line: string) => void;
  readonly onClose?: () => void;
  /** Called once, before the connection closes, when a line passes `maxLineChars`. */
  readonly onOverflow?: (maxLineChars: number) => void;
  /** The longest line (one message) accepted, in UTF-16 code units. */
  readonly maxLineChars?: number;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  /** The pieces of the line not yet ended by a newline, and their total length. */
  private partial: string[] = [];
  private partialLength = 0;
  private readonly maxLineChars: number;
  private closed = false;

  constructor(private readonly options: JsonRpcConnectionOptions) {
    this.maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
    options.input.setEncoding("utf8");
    options.input.on("data", (chunk: string) => this.receive(chunk));
    options.input.on("end", () => this.close());
    options.input.on("close", () => this.close());
    options.input.on("error", () => this.close());
    options.output.on("error", () => this.close());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new JsonRpcClosedError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: RpcId, result: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", id, result });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new JsonRpcClosedError());
    this.pending.clear();
    this.options.onClose?.();
  }

  private write(message: object): void {
    this.options.output.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: string): void {
    if (this.closed) return;
    let start = 0;
    let index = chunk.indexOf("\n");
    while (index >= 0) {
      const piece = chunk.slice(start, index);
      const length = this.partialLength + piece.length;
      const line = this.partial.length > 0 ? this.partial.join("") + piece : piece;
      this.partial = [];
      this.partialLength = 0;
      if (length > this.maxLineChars) {
        this.overflow();
        return;
      }
      const trimmed = line.trim();
      if (trimmed.length > 0) this.dispatch(trimmed);
      if (this.closed) return;
      start = index + 1;
      index = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) {
      const rest = chunk.slice(start);
      this.partial.push(rest);
      this.partialLength += rest.length;
      if (this.partialLength > this.maxLineChars) this.overflow();
    }
  }

  private overflow(): void {
    this.partial = [];
    this.partialLength = 0;
    this.options.onOverflow?.(this.maxLineChars);
    this.close();
  }

  private dispatch(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.options.onMalformed?.(line);
      return;
    }
    const parsed = incomingSchema.safeParse(raw);
    if (!parsed.success) {
      this.options.onMalformed?.(line);
      return;
    }
    const message = parsed.data;
    if ("method" in message) {
      if ("id" in message) void this.answer(message.id, message.method, message.params);
      else this.options.onNotification(message.method, message.params);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(
        new JsonRpcError(message.error.code, message.error.message, message.error.data),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private async answer(id: RpcId, method: string, params: unknown): Promise<void> {
    let outcome: RequestOutcome;
    try {
      outcome = await this.options.onRequest(method, params, id);
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.write({ jsonrpc: "2.0", id, error: { code: -32603, message } });
      return;
    }
    if (this.closed) return;
    if (outcome !== null && "deferred" in outcome) return;
    if (outcome === null) {
      this.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }
    this.write({ jsonrpc: "2.0", id, result: outcome.result });
  }
}
