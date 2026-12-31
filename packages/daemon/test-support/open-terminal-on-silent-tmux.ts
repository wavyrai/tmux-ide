/**
 * Opens a terminal as the daemon does, on a tmux that stops answering in between:
 * `open-terminal-on-silent-tmux.ts <tmux>`, with the server by name. It prints
 * "issued" and waits for a line, which the caller sends once tmux is silent. Then
 * it prints how the terminal ended, and the longest time that the process stood
 * still: for that long, the daemon would answer nobody.
 */
import { EventEmitter, once } from "node:events";
import { createTmuxSocketFence } from "../src/lib/tmux-socket-fence.ts";
import { WorkspaceRegistry } from "../src/lib/workspace-registry.ts";
import {
  TERMINAL_ATTACHMENT_REDEEM_PATH,
  TERMINAL_ATTACHMENT_WEBSOCKET_PROTOCOL,
  type DirectTerminalSocket,
} from "../src/terminal/attachments/direct-websocket.ts";
import { createNativeTerminalAttachmentRuntime } from "../src/terminal/attachments/native-runtime.ts";

class Socket extends EventEmitter implements DirectTerminalSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly closed = once(this, "close");
  send(): void {}
  close(code?: number, reason?: string): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close", code, reason);
  }
}

const [executablePath = ""] = process.argv.slice(2);
const trustedCwd = process.cwd();
const daemonInstanceId = "daemon-silent";
const requestId = "cf59df74-d1fd-456b-afdf-b16f15b7b8ca";
const hostClientId = "test-host:silent";
const authority = { executablePath, socketSelector: { kind: "name", name: "default" } } as const;

const registry = new WorkspaceRegistry({ dir: trustedCwd, listSessions: () => [] });
registry.add({ name: "workspace.silent", sessionName: "work", projectDir: trustedCwd });
const { admission } = createNativeTerminalAttachmentRuntime({
  daemonInstanceId,
  webSocketUrl: "ws://127.0.0.1:6070/v1/terminal/attachments/redeem",
  registry,
  admission: {
    bindSessionRuntime: () => ({
      generation: daemonInstanceId,
      session: "work",
      clientId: hostClientId,
      assertController: () => undefined,
      close: async () => undefined,
    }),
  },
  tmuxAuthority: {
    ...authority,
    trustedCwd,
    socketFence: createTmuxSocketFence(authority, executablePath, process.env),
  },
});
const issued = await admission.issue(
  {
    protocolVersion: 1,
    target: { workspaceName: "workspace.silent", semanticPaneId: "pane.silent" },
    viewerMode: "interactive",
    geometryOwnership: "passive",
    viewport: { cols: 100, rows: 30 },
  },
  { requestId, projectIdentity: "project", rendererOrigin: "tmux-ide://app", hostClientId },
);
process.stdout.write("issued\n");
await once(process.stdin, "data");

let longestMs = 0;
let last = performance.now();
const look = () => {
  const now = performance.now();
  longestMs = Math.max(longestMs, now - last);
  last = now;
};
setInterval(look, 20);
const upgrade = admission.reserveUpgrade({
  path: TERMINAL_ATTACHMENT_REDEEM_PATH,
  protocols: [TERMINAL_ATTACHMENT_WEBSOCKET_PROTOCOL],
  origin: "tmux-ide://app",
});
if (!upgrade.accepted) throw new Error(upgrade.code);
const socket = new Socket();
upgrade.admission.bind(socket);
const ticket = issued.redemptionTicket;
const redeem = { type: "redeem", protocolVersion: 1, ticket, requestId, daemonInstanceId };
socket.emit("message", JSON.stringify(redeem), false);
const [code, reason] = (await socket.closed) as [number, string];
look();
process.stdout.write(JSON.stringify({ code, reason, longestMs: Math.round(longestMs) }), () =>
  process.exit(0),
);
