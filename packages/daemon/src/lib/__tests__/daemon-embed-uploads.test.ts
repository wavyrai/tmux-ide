import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UPLOAD_MAX_BYTES, UPLOADS_PATH, UploadResponseSchemaZ } from "@tmux-ide/contracts";
import { setDaemonShutdownBackend } from "../../command-center/actions/handlers/daemon-shutdown.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { WorkspaceRegistry, _setDefaultWorkspaceRegistryForTests } from "../workspace-registry.ts";
import { declareDaemonWithoutTmuxServer } from "../../../test-support/tmux-isolation-vitest.ts";

// The upload route as the real daemon wires it (#900 review item 4): the
// shipped daemon offers uploads and stores them under its state home.
declareDaemonWithoutTmuxServer();

const OWNER = "uploads-owner";
const ENV_KEYS = [
  "TMUX_IDE_DAEMON_INFO_DIR",
  "TMUX_IDE_REGISTRY_DIR",
  "TMUX_IDE_SETTINGS_DIR",
  "TMUX_IDE_HOME",
] as const;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);

let stateDir: string;
let previousEnv: Record<string, string | undefined>;
let handle: EmbeddedDaemonHandle | null = null;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "tmux-ide-uploads-"));
  previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) process.env[key] = stateDir;
  _setDefaultWorkspaceRegistryForTests(
    new WorkspaceRegistry({ dir: stateDir, listSessions: () => [] }),
  );
  setDaemonShutdownBackend(null);
});

afterEach(async () => {
  await handle?.stop().catch(() => undefined);
  handle = null;
  setDaemonShutdownBackend(null);
  _setDefaultWorkspaceRegistryForTests(null);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
});

describe.sequential("the embedded daemon's upload route", () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it("is offered, and stores an upload under the state home", async () => {
    handle = await startEmbeddedDaemon({ silent: true, localBypassToken: OWNER });
    const base = `http://127.0.0.1:${handle.port}`;
    const capabilities = await fetch(`${base}/api/v2/capabilities?uploads=1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const body = (await capabilities.json()) as { capabilities?: { uploads?: unknown } };
    expect(body.capabilities?.uploads).toEqual({
      version: 1,
      path: UPLOADS_PATH,
      maxBytes: UPLOAD_MAX_BYTES,
    });

    const response = await fetch(`${base}${UPLOADS_PATH}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OWNER}`, "Content-Type": "application/octet-stream" },
      body: PNG,
    });
    expect(response.status).toBe(200);
    const { upload } = UploadResponseSchemaZ.parse(await response.json());
    const id = createHash("sha256").update(PNG).digest("hex");
    expect(upload.path).toBe(join(stateDir, "uploads", `${id}.png`));
    expect(readFileSync(upload.path).equals(PNG)).toBe(true);
    expect(statSync(upload.path).mode & 0o777).toBe(0o600);
  });
});
