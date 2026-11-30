import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { JsonRpcConnection } from "./json-rpc.js";

function pair() {
  const fromPeer = new PassThrough();
  const toPeer = new PassThrough();
  const written: string[] = [];
  toPeer.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
  const notifications: Array<{ method: string; params: unknown }> = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  const connection = new JsonRpcConnection({
    input: fromPeer,
    output: toPeer,
    onNotification: (method, params) => notifications.push({ method, params }),
    onRequest: async (method, params) => {
      requests.push({ method, params });
      if (method === "known") return { result: { fine: true } };
      return null;
    },
  });
  const sent = () =>
    written
      .join("")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { fromPeer, connection, notifications, requests, sent };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("JsonRpcConnection", () => {
  it("routes a response split across chunks to its request", async () => {
    const { fromPeer, connection, sent } = pair();
    const answer = connection.request("session/new", { cwd: "/w" });
    expect(sent()).toEqual([
      { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w" } },
    ]);
    fromPeer.write('{"jsonrpc":"2.0","id":1,"res');
    fromPeer.write('ult":{"sessionId":"s"}}\n');
    expect(await answer).toEqual({ sessionId: "s" });
  });

  it("rejects a request answered with an error", async () => {
    const { fromPeer, connection } = pair();
    const answer = connection.request("x", {});
    fromPeer.write('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"no"}}\n');
    await expect(answer).rejects.toThrow("no");
  });

  it("delivers notifications and answers unknown requests with method not found", async () => {
    const { fromPeer, notifications, requests, sent } = pair();
    fromPeer.write('{"jsonrpc":"2.0","method":"session/update","params":{"a":1}}\n');
    fromPeer.write('{"jsonrpc":"2.0","id":7,"method":"fs/read_text_file","params":{}}\n');
    fromPeer.write('{"jsonrpc":"2.0","id":8,"method":"known","params":{}}\n');
    await tick();
    expect(notifications).toEqual([{ method: "session/update", params: { a: 1 } }]);
    expect(requests.map((request) => request.method)).toEqual(["fs/read_text_file", "known"]);
    expect(sent()).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        error: { code: -32601, message: "Method not found: fs/read_text_file" },
      },
      { jsonrpc: "2.0", id: 8, result: { fine: true } },
    ]);
  });

  it("rejects pending requests when the stream closes", async () => {
    const { fromPeer, connection } = pair();
    const answer = connection.request("x", {});
    fromPeer.end();
    await expect(answer).rejects.toThrow("closed");
  });

  it("matches responses by id when answered out of order", async () => {
    const { fromPeer, connection } = pair();
    const first = connection.request("a", {});
    const second = connection.request("b", {});
    fromPeer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: "B" })}\n`);
    fromPeer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "A" })}\n`);
    expect(await first).toBe("A");
    expect(await second).toBe("B");
  });

  it("survives malformed and non-JSON-RPC lines", async () => {
    const fromPeer = new PassThrough();
    const malformed: string[] = [];
    const connection = new JsonRpcConnection({
      input: fromPeer,
      output: new PassThrough(),
      onNotification: () => {},
      onRequest: async () => null,
      onMalformed: (line) => malformed.push(line),
    });
    const answer = connection.request("a", {});
    fromPeer.write('not json\n{"x":1}\n');
    fromPeer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "A" })}\n`);
    expect(await answer).toBe("A");
    expect(malformed).toEqual(["not json", '{"x":1}']);
  });

  it("accepts a line at the cap in many chunks, and closes on a line past it", async () => {
    const fromPeer = new PassThrough();
    const overflows: number[] = [];
    const connection = new JsonRpcConnection({
      input: fromPeer,
      output: new PassThrough(),
      onNotification: () => {},
      onRequest: async () => null,
      onOverflow: (limit) => overflows.push(limit),
      maxLineChars: 64,
    });
    const first = connection.request("a", {});
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(28) });
    expect(line.length).toBe(64);
    for (const char of line) fromPeer.write(char);
    fromPeer.write("\n");
    expect(await first).toBe("x".repeat(28));
    const second = connection.request("b", {});
    fromPeer.write("y".repeat(40));
    fromPeer.write("y".repeat(40));
    await expect(second).rejects.toThrow("closed");
    expect(overflows).toEqual([64]);
    expect(connection.isClosed).toBe(true);
  });

  it("closes on an over-long line that does end with a newline", async () => {
    const fromPeer = new PassThrough();
    const overflows: number[] = [];
    const connection = new JsonRpcConnection({
      input: fromPeer,
      output: new PassThrough(),
      onNotification: () => {},
      onRequest: async () => null,
      onOverflow: (limit) => overflows.push(limit),
      maxLineChars: 64,
    });
    const answer = connection.request("a", {});
    fromPeer.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: "z".repeat(80) })}\n`);
    await expect(answer).rejects.toThrow("closed");
    expect(overflows).toEqual([64]);
  });
});
