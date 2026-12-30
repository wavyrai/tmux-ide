import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTmuxSocketFence, isTmuxSocketUnbound } from "./tmux-socket-fence.ts";
import type { WorkspacePaneTmuxAuthority } from "./workspace-pane-creation.ts";

let root = "";
let socket = "";
const servers: Server[] = [];
beforeEach(() => {
  root = mkdtempSync("/tmp/tmux-fence-");
  socket = join(root, "s");
});
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});
const listen = () =>
  new Promise<void>((resolve) => {
    const server = createServer();
    servers.push(server);
    server.listen(socket, resolve);
  });
const authority = (): WorkspacePaneTmuxAuthority => ({
  executablePath: process.execPath,
  socketSelector: { kind: "path", path: socket },
});

it("uses the path before anything is there, and the first server that answered after that (#1091)", async () => {
  const own = authority();
  const fence = createTmuxSocketFence(own, process.execPath, {});
  expect(fence.resolve()).toEqual(["-S", socket]);
  expect(isTmuxSocketUnbound(own)).toBe(true);
  // What a crashed tmux left behind binds nobody: no server answered there.
  await listen();
  expect(fence.resolve()[1]).toMatch(/\/s$/u);
  renameSync(socket, join(root, "crashed"));
  await listen();
  expect(await fence.resolveAsync()).toEqual(fence.resolve());
  fence.answered();
  expect(isTmuxSocketUnbound(own)).toBe(false);
  renameSync(socket, join(root, "first"));
  await listen();
  // A runner made later belongs to the same server.
  const later = createTmuxSocketFence(own, process.execPath, {});
  expect(() => fence.resolve()).toThrow("changed before use");
  expect(() => later.resolve()).toThrow("changed before use");
  await expect(later.resolveAsync()).rejects.toThrow("changed before use");
});

it("refuses a path where something else than a socket is", () => {
  const fence = createTmuxSocketFence(
    { executablePath: process.execPath, socketSelector: { kind: "path", path: root } },
    process.execPath,
    {},
  );
  expect(() => fence.resolve()).toThrow("invalid");
});
