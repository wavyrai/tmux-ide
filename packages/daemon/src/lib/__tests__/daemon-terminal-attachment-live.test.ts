import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  TERMINAL_ATTACHMENT_ISSUE_PATH,
  TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
  TerminalAttachmentIssueResultSchemaZ,
  type TerminalAttachmentIssueDescriptor,
} from "@tmux-ide/contracts";

import { inspectCanonicalDaemonInfo } from "../canonical-daemon.ts";
import { startEmbeddedDaemon, type EmbeddedDaemonHandle } from "../daemon-embed.ts";
import { _setDefaultWorkspaceRegistryForTests, WorkspaceRegistry } from "../workspace-registry.ts";

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

// A service or a container often has no locale. tmux then gives tabs and accents as
// "_", unless each client says that it reads UTF-8 (#1272).
for (const [environment, sessionName] of [
  ["in the locale of this run", "daemon-attachment-source"],
  ["without a locale", "wörk"],
] as const)
  describe
    .skipIf(!hasTmux)
    .sequential(
      `embedded daemon direct attachment isolated tmux integration, ${environment}`,
      () => {
        // Real embedded daemon + tmux + node-pty. Under parallel load the beforeAll
        // and the redeem/attach path are starved past the default hook/test
        // budgets, so widen both. Assertions are unchanged.
        vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

        // Keep the canonicalized -S path below the Unix-domain socket limit on macOS.
        const root = mkdtempSync(join("/tmp", "tmux-ide-a2-live-"));
        const socketPath = join(root, "tmux.sock");
        const workspaceName = "workspace.live-daemon";
        const semanticPaneId = "pane.live-daemon";
        const ownerToken = `owner-${randomUUID()}`;
        const executablePath = realpathSync(
          execFileSync("which", ["tmux"], { encoding: "utf8" }).trim(),
        );
        const previousEnvironment: Record<string, string | undefined> = {};
        let handle: EmbeddedDaemonHandle | null = null;

        const run = (argv: readonly string[]): string =>
          execFileSync(executablePath, ["-u", "-S", socketPath, ...argv], {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 128 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
          }).replace(/(?:\r?\n)+$/u, "");

        beforeAll(() => {
          for (const name of [
            "TMUX",
            "TMUX_IDE_DAEMON_INFO_DIR",
            "TMUX_IDE_REGISTRY_DIR",
            "TMUX_IDE_SETTINGS_DIR",
            "TMUX_IDE_HOME",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
          ]) {
            previousEnvironment[name] = process.env[name];
          }
          if (environment === "without a locale")
            for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) delete process.env[name];
          process.env.TMUX_IDE_DAEMON_INFO_DIR = root;
          process.env.TMUX_IDE_REGISTRY_DIR = join(root, "registry");
          process.env.TMUX_IDE_SETTINGS_DIR = join(root, "settings");
          process.env.TMUX_IDE_HOME = root;

          run([
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            sessionName,
            "printf 'gr\\303\\274n\\n'; exec sleep 300",
          ]);
          run([
            "set-option",
            "-p",
            "-t",
            `=${sessionName}:0.0`,
            "@tmux_ide_pane_id",
            semanticPaneId,
          ]);
          process.env.TMUX = `${socketPath},${process.pid},0`;

          const registry = new WorkspaceRegistry({
            dir: join(root, "registry"),
            listSessions: () => [sessionName],
          });
          registry.add({ name: workspaceName, sessionName, projectDir: root });
          _setDefaultWorkspaceRegistryForTests(registry);
        });

        afterAll(async () => {
          await handle?.stop({ gracefulMs: 100 }).catch(() => undefined);
          handle = null;
          _setDefaultWorkspaceRegistryForTests(null);
          spawnSync(executablePath, ["-S", socketPath, "kill-server"], { stdio: "ignore" });
          for (const [name, value] of Object.entries(previousEnvironment)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
          rmSync(root, { recursive: true, force: true });
        });

        it("keeps the standalone handle current across two real restarts", async () => {
          handle = await startEmbeddedDaemon({
            bindHostname: "127.0.0.1",
            localBypassToken: ownerToken,
            silent: true,
          });
          const callerHandle = handle;
          const originalPort = callerHandle.port;
          const nativePid = run(["display-message", "-p", "#{pid}"]);
          const identities = new Set([callerHandle.instanceId]);
          for (let cycle = 0; cycle < 2; cycle++) {
            const oldIdentity = callerHandle.instanceId;
            const restarted = await fetch(
              `${callerHandle.apiBaseUrl}/api/v2/action/daemon.restart`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${ownerToken}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({ expectedInstanceId: oldIdentity }),
              },
            );
            expect(await restarted.json()).toMatchObject({ ok: true });
            await vi.waitFor(() => expect(callerHandle.instanceId).not.toBe(oldIdentity), {
              timeout: 10_000,
            });
            expect(callerHandle.port).toBe(originalPort);
            expect(callerHandle.apiBaseUrl).toBe(`http://127.0.0.1:${originalPort}`);
            expect(callerHandle.wsUrl).toBe(`ws://127.0.0.1:${originalPort}/ws/events`);
            expect(callerHandle.localBypassToken).toBe(ownerToken);
            expect(identities.has(callerHandle.instanceId)).toBe(false);
            identities.add(callerHandle.instanceId);
            const canonical = inspectCanonicalDaemonInfo();
            expect(canonical.status).toBe("valid");
            if (canonical.status === "valid")
              expect(canonical.info.instanceId).toBe(callerHandle.instanceId);
            expect(await callerHandle.tmuxAuthorityReplaced!()).toBe(false);
            expect(run(["display-message", "-p", "#{pid}"])).toBe(nativePid);
          }
          await callerHandle.stop({ gracefulMs: 100 });
          handle = null;
          expect(inspectCanonicalDaemonInfo().status).toBe("missing");
          expect(run(["list-sessions", "-F", "#{session_name}"])).toBe(sessionName);
        });

        it("issues over HTTP, redeems over the direct boundary, launches node-pty, and drains before canonical retirement", async () => {
          expect(
            execFileSync(
              executablePath,
              ["-u", "-S", socketPath, "list-sessions", "-F", "#{session_name}\t#{session_id}"],
              {
                cwd: process.cwd(),
                encoding: "utf8",
                env: { TERM: process.env.TERM ?? "xterm-256color" },
                stdio: ["ignore", "pipe", "pipe"],
              },
            ),
          ).toContain(sessionName);
          handle = await startEmbeddedDaemon({
            localBypassToken: ownerToken,
            silent: true,
          });
          expect(handle.compatibilityTerminalAttachmentRuntimeConstructed()).toBe(false);
          const requestId = randomUUID();
          const response = await fetch(`${handle.apiBaseUrl}${TERMINAL_ATTACHMENT_ISSUE_PATH}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ownerToken}`,
              "Content-Type": "application/json",
              Origin: "tmux-ide://app",
              "X-Tmux-Ide-Expected-Daemon-Instance-Id": handle.instanceId,
              "X-Tmux-Ide-Host-Client-Id": "test-host:daemon-live",
              "X-Tmux-Ide-Request-Id": requestId,
            },
            body: JSON.stringify({
              requestId,
              expectedDaemonInstanceId: handle.instanceId,
              attachment: {
                protocolVersion: TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
                target: { workspaceName, semanticPaneId },
                viewerMode: "interactive",
                geometryOwnership: "passive",
                viewport: { cols: 100, rows: 30 },
              },
            }),
          });
          const result = TerminalAttachmentIssueResultSchemaZ.parse(await response.json());
          expect(result.status).toBe("issued");
          expect(handle.compatibilityTerminalAttachmentRuntimeConstructed()).toBe(true);
          if (result.status !== "issued") throw new Error(result.error.code);
          const descriptor: TerminalAttachmentIssueDescriptor = result.descriptor;
          expect(descriptor).toMatchObject({
            daemonInstanceId: handle.instanceId,
            requestId,
            effectiveViewerMode: "interactive",
            effectiveGeometryOwnership: "passive",
          });

          const socket = new WebSocket(descriptor.webSocketUrl, descriptor.subprotocol, {
            origin: "tmux-ide://app",
          });
          let shown = Buffer.alloc(0);
          socket.on("message", (data: Buffer, isBinary) => {
            if (isBinary) shown = Buffer.concat([shown, data]);
          });
          const ready = new Promise<unknown>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error("direct attachment did not become ready")),
              15_000,
            );
            socket.on("error", reject);
            socket.on("close", (code, reason) => {
              clearTimeout(timeout);
              reject(new Error(`direct attachment closed before ready: ${code} ${String(reason)}`));
            });
            socket.on("message", (data, isBinary) => {
              if (isBinary) return;
              const parsed = JSON.parse(data.toString()) as { type?: string };
              if (parsed.type === "error") {
                clearTimeout(timeout);
                reject(new Error(`direct attachment error: ${data.toString()}`));
                return;
              }
              if (parsed.type !== "ready") return;
              clearTimeout(timeout);
              resolve(parsed);
            });
          });
          await new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          });
          socket.send(
            JSON.stringify({
              type: "redeem",
              protocolVersion: TERMINAL_ATTACHMENT_PROTOCOL_VERSION,
              ticket: descriptor.redemptionTicket,
              requestId,
              daemonInstanceId: handle.instanceId,
            }),
          );

          await expect(ready).resolves.toMatchObject({
            type: "ready",
            sourceGrid: { cols: expect.any(Number), rows: expect.any(Number) },
            clientViewport: { cols: expect.any(Number), rows: expect.any(Number) },
          });
          expect(run(["list-sessions", "-F", "#{session_name}"])).toContain(sessionName);
          await vi.waitFor(() => expect(shown.toString("utf8")).toContain("grün"), {
            timeout: 10_000,
          });

          const socketClosed = new Promise<void>((resolve) =>
            socket.once("close", () => resolve()),
          );
          await handle.stop({ gracefulMs: 500 });
          await expect(socketClosed).resolves.toBeUndefined();
          handle = null;

          expect(inspectCanonicalDaemonInfo().status).toBe("missing");
          expect(run(["list-sessions", "-F", "#{session_name}"])).toBe(sessionName);
        }, 30_000);
      },
    );
