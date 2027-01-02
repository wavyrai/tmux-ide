// A stand-in daemon for the live restart test: it runs the chat runtime on a
// private tmux socket, creates one chat pane, prints {"chatId","pane"} as one
// JSON line, and then serves until it is killed. The test SIGKILLs it in the
// middle of a turn, the way a daemon crash or a forced restart ends one.
// Config is JSON in CHAT_HOST_CONFIG.
import { execFile } from "node:child_process";
import process from "node:process";
import { promisify } from "node:util";
import type { ChatPaneTarget } from "../chat-panes.js";
import { ChatRuntime } from "../chat-runtime.js";
import { ChatService } from "../chat-service.js";

interface HostConfig {
  readonly root: string;
  readonly socketPath: string;
  readonly tmuxSocket: string;
  readonly cli: readonly string[];
  readonly paneEnv: Record<string, string>;
  readonly agent: { readonly command: string; readonly args: string[] };
  readonly agentEnv: Record<string, string>;
  readonly target: ChatPaneTarget;
  readonly cwd: string;
}

const execFileAsync = promisify(execFile);
const config = JSON.parse(process.env.CHAT_HOST_CONFIG ?? "") as HostConfig;
const runtime = await ChatRuntime.start({
  service: new ChatService({
    root: config.root,
    harnesses: [
      {
        id: "custom",
        launch: (env) => ({
          command: config.agent.command,
          args: config.agent.args,
          env: { ...env, ...config.agentEnv },
        }),
      },
    ],
  }),
  socketPath: config.socketPath,
  run: async (args) => (await execFileAsync("tmux", ["-S", config.tmuxSocket, ...args])).stdout,
  cli: config.cli,
  paneEnv: config.paneEnv,
  watchIntervalMs: 100,
});
const created = await runtime.createChat({
  harness: "custom",
  target: config.target,
  cwd: config.cwd,
});
process.stdout.write(`${JSON.stringify(created)}\n`);
setInterval(() => {}, 60_000);
