import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTmuxSocketFence } from "./tmux-socket-fence.ts";
import { createTmuxSocketPath } from "./tmux-socket-path.ts";
import { captureUnixSocketIdentity } from "./unix-socket-authority.ts";

let root: string;
let socket: string;
let program: string;
const servers: Server[] = [];
const listen = async () => {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
};
beforeEach(async () => {
  root = mkdtempSync("/tmp/socket-path-");
  socket = join(root, "s");
  // A tmux that no server answers. Asking it leaves a file behind.
  program = join(root, "tmux");
  writeFileSync(program, `#!/bin/sh\necho asked >> '${root}/asked'\nexit 1\n`);
  chmodSync(program, 0o755);
  await listen();
});
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  rmSync(root, { recursive: true, force: true });
});
const asked = () => {
  try {
    renameSync(join(root, "asked"), join(root, "asked-before"));
    return true;
  } catch {
    return false;
  }
};

it("knows the socket at a path without asking tmux, until another server has it", async () => {
  const authority = {
    executablePath: program,
    socketSelector: { kind: "path", path: socket },
  } as const;
  const read = createTmuxSocketPath(authority);
  expect(read()).toMatch(/\/s$/u);
  createTmuxSocketFence(authority, program, {}).observe(captureUnixSocketIdentity(socket));
  renameSync(socket, join(root, "old"));
  await listen();
  expect(read).toThrow("changed before use");
  expect(asked()).toBe(false);
});

it("asks tmux for a named socket only until its server was seen", () => {
  const authority = {
    executablePath: program,
    socketSelector: { kind: "name", name: "own-test" },
  } as const;
  const read = createTmuxSocketPath(authority);
  expect(read()).toBe("");
  expect(asked()).toBe(true);
  createTmuxSocketFence(authority, program, {}).observe(captureUnixSocketIdentity(socket));
  expect(read()).toMatch(/\/s$/u);
  expect(asked()).toBe(false);
});
