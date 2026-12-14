// The placeholder for the live chat-pane tests: `tmux-ide chat <id>` without
// the CLI around it. argv: <socket path> chat <chatId>.
import process from "node:process";
import type { ChatId } from "../chat-model.js";
import { runChatViewer } from "../chat-viewer.js";

const [socketPath, verb, chatId] = process.argv.slice(2);
if (socketPath === undefined || verb !== "chat" || chatId === undefined) {
  process.stderr.write("usage: chat-viewer-main <socket> chat <chatId>\n");
  process.exit(2);
}
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const code = await runChatViewer({
  socketPath,
  chatId: chatId as ChatId,
  input: process.stdin,
  output: process.stdout,
  reconnectDelayMs: 100,
  signal: controller.signal,
});
process.exit(code);
