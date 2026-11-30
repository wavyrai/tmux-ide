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
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class JsonRpcConnection {
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private buffer = "";
  private closed = false;

  constructor(private readonly options: JsonRpcConnectionOptions) {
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
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) this.dispatch(line);
      index = this.buffer.indexOf("\n");
    }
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
