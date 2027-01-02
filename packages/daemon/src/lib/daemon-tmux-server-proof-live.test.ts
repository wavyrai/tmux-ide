/**
 * What the daemon proves to a joining command, with real tmux servers. After its
 * server was replaced it is as strict as at a normal start (#1268).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDaemonTmuxServerProof } from "./daemon-tmux-server-proof.ts";
import {
  createServerGenerationFencedTmuxAsyncRunner,
  type NativeTmuxServerIdentity,
} from "./tmux-server-generation-runner.ts";
import { createTmuxServerPresence } from "./tmux-server-presence.ts";
import { captureTmuxServerProof } from "./tmux-server-proof.ts";
import {
  createPinnedWorkspaceTmuxRunner,
  type WorkspacePaneTmuxAuthority,
} from "./workspace-pane-creation.ts";
import { sendSignal } from "../../test-support/process-signal.ts";

const executablePath = realpathSync(execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
let root: string;
let socket: string;
const pids: number[] = [];
const tmux = (...args: string[]) =>
  execFileSync(executablePath, ["-S", socket, "-f", "/dev/null", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
const authority = (): WorkspacePaneTmuxAuthority => ({
  executablePath,
  socketSelector: { kind: "path", path: socket },
});
/** Starts a server on the socket, as the one that the daemon has or as another one. */
const start = (): NativeTmuxServerIdentity => {
  tmux("new-session", "-d", "-s", "work", "exec sleep 300");
  const [pid, startTime] = tmux("display-message", "-p", "#{pid} #{start_time}").split(" ");
  pids.push(Number(pid));
  return { pid: pid!, startTime: startTime! };
};
const gone = async (pid: string) => {
  sendSignal(pid, "SIGKILL");
  await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow());
};
/** The daemon as it is once it took this server in. */
const daemon = (
  identity: NativeTmuxServerIdentity,
  isOther?: () => Promise<boolean | null>,
): (() => ReturnType<ReturnType<typeof createDaemonTmuxServerProof>>) => {
  const pinned = authority();
  const runAsync = createServerGenerationFencedTmuxAsyncRunner(pinned, identity);
  // The first answer pins the socket, as for each server that the daemon takes in.
  createPinnedWorkspaceTmuxRunner(pinned)(["display-message", "-p", ""]);
  const presence = createTmuxServerPresence({
    server: () => identity,
    ...(isOther ? { isOther } : {}),
  });
  return createDaemonTmuxServerProof({
    authority: pinned,
    server: () => ({ identity, runAsync }),
    ended: presence.absent,
  });
};
const command = () => captureTmuxServerProof(createPinnedWorkspaceTmuxRunner(authority()));

beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/proof-live-"));
  socket = join(root, "s");
});
afterEach(() => {
  for (const pid of pids.splice(0))
    try {
      sendSignal(pid, "SIGKILL");
    } catch {
      // It ended.
    }
  rmSync(root, { recursive: true, force: true });
});

it("proves its own server, and none once that ended", async () => {
  const own = start();
  const proof = daemon(own);
  expect(await proof()).toEqual(command());
  await gone(own.pid);
  expect(await proof()).toMatchObject({ kind: "unbound-name" });
});

it("proves nothing while another server has the path of the one that ended", async () => {
  const own = start();
  const proof = daemon(own);
  await gone(own.pid);
  start();
  expect(command()).toMatchObject({ kind: "live" });
  expect(await proof()).toBeNull();
});

it("proves nothing while its own server lives and another one took the path", async () => {
  const proof = daemon(start());
  unlinkSync(socket);
  start();
  expect(await proof()).toBeNull();
});

it("proves nothing while its own server lives without its socket file", async () => {
  const proof = daemon(start());
  unlinkSync(socket);
  expect(await proof()).toBeNull();
});

it.each([
  ["known", true],
  ["not known", null],
])(
  "proves nothing for another server with the process id of its own, that being %s",
  async (_, other) => {
    const now = start();
    const before = { pid: now.pid, startTime: String(Number(now.startTime) - 60) };
    expect(await daemon(before, async () => other)()).toBeNull();
  },
);

// Another user's socket refuses the connection, as one without permissions does.
it.skipIf(process.getuid!() === 0)(
  "proves nothing when the path has a socket that it may not open",
  async () => {
    const own = start();
    const proof = daemon(own);
    await gone(own.pid);
    start();
    chmodSync(socket, 0o000);
    expect(await proof()).toBeNull();
  },
);
