import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  createPinnedWorkspaceTmuxAsyncRunner,
  createPinnedWorkspaceTmuxRunner,
} from "./workspace-pane-creation.ts";

it("lets tmux start no server, except once for a new session that may (#1241)", async () => {
  const folder = mkdtempSync(join(tmpdir(), "pinned-runner-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const executablePath = join(folder, "tmux");
  // The question for the socket's path fails: no server is known.
  writeFileSync(
    executablePath,
    `#!/bin/sh\ncase "$*" in *socket_path*) exit 1;; esac\necho "$*" >> '${folder}/calls'\n`,
    { mode: 0o755 },
  );
  const authority = { executablePath, socketSelector: { kind: "name" as const, name: "x" } };
  const calls = () => readFileSync(join(folder, "calls"), "utf8").trim().split("\n");

  createPinnedWorkspaceTmuxRunner(authority)(["new-session", "-d"]);
  await createPinnedWorkspaceTmuxAsyncRunner(authority)(["new-session", "-d"]);
  const starting = createPinnedWorkspaceTmuxRunner(authority, { mayStartServer: true });
  starting(["list-sessions"]);
  starting(["new-session", "-d"]);
  starting(["new-session", "-d"]);
  const startingAsync = createPinnedWorkspaceTmuxAsyncRunner(authority, { mayStartServer: true });
  await startingAsync(["list-sessions"]);
  await startingAsync(["new-session", "-d"]);
  await startingAsync(["new-session", "-d"]);
  expect(calls()).toEqual([
    "-L x -N -u new-session -d",
    "-L x -N -u new-session -d",
    "-L x -N -u list-sessions",
    "-L x -u new-session -d",
    "-L x -N -u new-session -d",
    "-L x -N -u list-sessions",
    "-L x -u new-session -d",
    "-L x -N -u new-session -d",
  ]);
});
