import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refuseUpgrade } from "./refuse-upgrade.ts";

const UPGRADE = "GET /x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";

describe("refuseUpgrade", () => {
  let server: Server;
  let refused: Socket;
  const clients: Socket[] = [];
  const connections = () =>
    new Promise<number>((resolve, reject) =>
      server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
    );
  /** A client that never closes its side, whatever the server does. */
  const ask = async (then = "") => {
    server = createServer();
    server.on("upgrade", (_request, socket: Socket) => {
      refused = socket;
      refuseUpgrade(socket, 403);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const client = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    clients.push(client);
    client.on("error", () => undefined);
    let answer = "";
    client.on("data", (data) => (answer += String(data)));
    client.write(UPGRADE + then);
    await once(client, "end");
    return { client, answer };
  };
  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
    server.close();
  });

  it("answers, and ends the connection of a client that never closes", async () => {
    const { answer } = await ask();
    expect(answer).toBe("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    await vi.waitFor(async () => expect(await connections()).toBe(0), 3_000);
  });

  it("ends only the connection when the client resets it", async () => {
    await ask();
    // The same event a reset gives, at a moment we choose. Nobody else listens here.
    expect(() => refused.emit("error", new Error("read ECONNRESET"))).not.toThrow();
    expect(refused.destroyed).toBe(true);
  });

  it("gives the whole answer to a client that sent more than its request", async () => {
    const { answer } = await ask("x".repeat(512 * 1024));
    expect(answer).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n[^]*\r\n\r\n$/u);
    await vi.waitFor(async () => expect(await connections()).toBe(0), 3_000);
  });

  it.each([0, 128 * 1024])("ends at once when the client closes too, after %i bytes", async (n) => {
    const { client } = await ask("x".repeat(n));
    client.end();
    await vi.waitFor(async () => expect(await connections()).toBe(0), 500);
  });
});
