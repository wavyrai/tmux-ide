import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverLiveSessionSummaries } from "../command-center/discovery.ts";
import { createPaneTmux } from "./pane-tmux.ts";
import { WorkspaceMultiplexerAuthority } from "./workspace-multiplexer-verbs.ts";
import { WorkspaceRegistry } from "./workspace-registry.ts";

describe("passive fleet close", () => {
  it("closes an unregistered exact runtime session and refuses reused names or daemon generations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-close-"));
    const daemonInstanceId = randomUUID();
    let raw = "123\t$7\t456\twork";
    let alive = true;
    const calls: string[] = [];
    const authority = new WorkspaceMultiplexerAuthority({
      daemonInstanceId,
      registry: new WorkspaceRegistry({ dir, listSessions: () => [] }),
      io: {
        paneTmux: createPaneTmux({
          server: null,
          run: async (args) => {
            const command = args[5]!;
            calls.push(command);
            if (command === "kill-session -t '$7'") {
              expect(args[4]).toBe("#{==:#{session_id},$7}");
              alive = false;
              return "";
            }
            expect(alive).toBe(true);
            return raw;
          },
        }),
      },
    });
    const liveSessionId = discoverLiveSessionSummaries(() => raw)[0]!.liveSessionId;
    const target = { daemonInstanceId, liveSessionId, sessionName: "work" };
    const request = () => ({
      operationId: randomUUID(),
      expectedDaemonInstanceId: daemonInstanceId,
      intent: {
        verb: "workspace.session.kill" as const,
        workspaceName: "work",
        fleetTarget: { ...target },
      },
    });
    try {
      raw = "123\t$8\t457\twork";
      await expect(authority.mutate(request())).rejects.toThrow(/workspace/i);
      expect(calls.some((call) => call.startsWith("kill-session"))).toBe(false);
      raw = "123\t$7\t456\twork";
      const stale = request();
      stale.intent.fleetTarget.daemonInstanceId = randomUUID();
      await expect(authority.mutate(stale)).rejects.toThrow(/daemon/i);
      expect(await authority.mutate(request())).toMatchObject({ outcome: "applied" });
      expect(calls).toContainEqual("kill-session -t '$7'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
