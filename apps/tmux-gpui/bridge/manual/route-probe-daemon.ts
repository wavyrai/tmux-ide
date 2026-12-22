// The real daemon's HTTP routes on loopback, with a new identity and token at
// each start, for source_real_daemon_tests.rs. Prints the record as one line.
// Usage: node --import tsx route-probe-daemon.ts CHECKOUT PORT
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, port] = process.argv.slice(2);
if (!checkout || !port) throw new Error("Usage: route-probe-daemon.ts CHECKOUT PORT");
const server = join(checkout, "packages/daemon/src/command-center/server.ts");
const { createApp } = await import(pathToFileURL(server).href);
const { getRequestListener } = createRequire(server)("@hono/node-server");

const identity = {
  productVersion: "2.9.31",
  instanceId: randomUUID(),
  startedAt: new Date().toISOString(),
};
const authToken = randomBytes(32).toString("hex");
const app = createApp({ daemonIdentity: identity, remoteAccess: { ownerToken: authToken } });
const http = createServer(getRequestListener(app.fetch));
http.listen(Number(port), "127.0.0.1", async () => {
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const answer = await fetch(`http://127.0.0.1:${address.port}/identity`);
  const { protocolVersion } = (await answer.json()) as { protocolVersion: number };
  const record = { pid: process.pid, port: address.port, protocolVersion, ...identity };
  console.log(JSON.stringify({ ...record, bindHostname: "127.0.0.1", authToken }));
});
