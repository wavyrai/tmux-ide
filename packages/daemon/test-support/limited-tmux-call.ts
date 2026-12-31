/**
 * Makes one of the synchronous tmux calls that have a time limit, and prints what
 * our code makes of the result: `limited-tmux-call.ts <which> <tmux> <socket>`. A
 * process of its own, because a call that doesn't end holds up everything in it.
 */
import { WorkspaceRegistry } from "../src/lib/workspace-registry.ts";
import { createTmuxSocketFence } from "../src/lib/tmux-socket-fence.ts";
import { endHoldSession } from "../src/restore-server.ts";
import { MockPtyAdapter } from "../src/terminal/__tests__/MockPtyAdapter.ts";
import { planGroupedTmuxAttachment } from "../src/terminal/attachments/grouped-tmux.ts";
import { createNativeTerminalAttachmentRuntime } from "../src/terminal/attachments/native-runtime.ts";
import { PtyTmuxAttachmentLauncher } from "../src/terminal/attachments/pty-tmux-attachment-launcher.ts";
import { createUpgradeIo } from "../src/tmux-upgrade/io.ts";

const [which = "", tmux = "", socket = ""] = process.argv.slice(2);
const socketSelector = { kind: "path", path: socket } as const;
const trustedCwd = process.cwd();
const ID = "90becb1c-632c-486a-a7f9-3f351874e4af";
const messageOf = (error: unknown) => (error as Error).message;

const calls: Record<string, () => unknown> = {
  fence: () =>
    createTmuxSocketFence(
      { executablePath: tmux, socketSelector: { kind: "name", name: "default" } },
      tmux,
      process.env,
    )
      .resolve()
      .join(" "),
  restore() {
    // A command picks its own tmux, so the one to try has to be named there.
    process.env.TMUX_IDE_TMUX_BIN = tmux;
    try {
      endHoldSession();
      return "nothing";
    } catch (error) {
      return messageOf(error);
    }
  },
  upgrade() {
    try {
      return createUpgradeIo({
        target: { socketPath: socket },
        cliEntry: "",
        json: true,
      }).identify(tmux);
    } catch (error) {
      return messageOf(error);
    }
  },
  views: () =>
    createNativeTerminalAttachmentRuntime({
      daemonInstanceId: ID,
      webSocketUrl: "ws://127.0.0.1:6070/v1/terminal/attachments/redeem",
      registry: new WorkspaceRegistry({ dir: trustedCwd, listSessions: () => [] }),
      tmuxAuthority: { executablePath: tmux, socketSelector, trustedCwd },
      ptyAdapter: new MockPtyAdapter(),
    })
      .whenReady()
      .then(() => "ready", messageOf),
  async attach() {
    const { identity, viewport, viewerMode, geometryOwnership } = planGroupedTmuxAttachment({
      attachmentId: ID,
      generation: 0,
      target: { workspaceName: "workspace.alpha", semanticPaneId: "pane.worker" },
      viewerMode: "interactive",
      geometryOwnership: "passive",
      viewport: { cols: 120, rows: 40 },
      source: { sessionId: "$12", windowId: "@34", runtimePaneId: "%56", windowPaneCount: 1 },
    });
    const attempt = new PtyTmuxAttachmentLauncher({
      socketSelector,
      trustedCwd,
      tmuxExecutable: tmux,
      ptyAdapter: new MockPtyAdapter(),
    }).beginGuardedAttach({
      operation: "attach",
      identity: {
        attachmentId: identity.attachmentId,
        generation: identity.generation,
        viewSessionName: identity.viewSessionName,
        markerValue: identity.markerValue,
        expectedSourceSessionId: identity.durableSource.sessionId,
        expectedViewSessionId: "$90",
        expectedWindowId: identity.durableSource.windowId,
        expectedPaneId: identity.durableSource.runtimePaneId,
        expectedWindowPaneCount: 1,
      },
      viewport,
      viewerMode,
      geometryOwnership,
    });
    return attempt.outcome;
  },
};

const said = await calls[which]!();
process.stdout.write(JSON.stringify(said), () => process.exit(0));
