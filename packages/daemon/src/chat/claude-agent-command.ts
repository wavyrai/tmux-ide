import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { ACP_PROTOCOL_VERSION } from "./acp-schema.js";
import type { AgentExit } from "./agent-process.js";

/**
 * Claude Code's chat agent (the ACP adapter). tmux-ide ships it as a pinned
 * dependency (#933), so a chat works on a fresh install. The daemon runs the
 * copy in tmux-ide's own install with the daemon's own Node. Only when that
 * copy can't be found does it run `claude-agent-acp` from the PATH.
 */

export const CLAUDE_AGENT_PACKAGE = "@agentclientprotocol/claude-agent-acp";
export const CLAUDE_AGENT_BIN = "claude-agent-acp";
export const CLAUDE_AGENT_INSTALL = `npm i -g ${CLAUDE_AGENT_PACKAGE}`;

export type ClaudeAgentCommand =
  | {
      readonly source: "bundled";
      readonly command: string;
      readonly args: readonly [string];
      readonly version: string;
    }
  | { readonly source: "path"; readonly command: typeof CLAUDE_AGENT_BIN; readonly args: [] };

const PATH_COMMAND: ClaudeAgentCommand = { source: "path", command: CLAUDE_AGENT_BIN, args: [] };

const manifestSchema = z.object({
  version: z.string(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]),
});

export interface ResolveClaudeAgentOptions {
  /** Where resolution starts; tmux-ide's own module (bin/cli.js once bundled). */
  readonly from?: string | URL;
  /** The Node that runs the adapter. */
  readonly execPath?: string;
  /** Bun can't be trusted to be a Node; under it the PATH's adapter runs. */
  readonly runtimeIsNode?: boolean;
}

/** PURE apart from reading the installed package: which adapter a chat runs. */
export function resolveClaudeAgentCommand(
  options: ResolveClaudeAgentOptions = {},
): ClaudeAgentCommand {
  if (!(options.runtimeIsNode ?? process.versions.bun === undefined)) return PATH_COMMAND;
  try {
    const require = createRequire(options.from ?? import.meta.url);
    const manifestPath = require.resolve(`${CLAUDE_AGENT_PACKAGE}/package.json`);
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin[CLAUDE_AGENT_BIN];
    if (bin === undefined) return PATH_COMMAND;
    const script = resolve(dirname(manifestPath), bin);
    if (!existsSync(script)) return PATH_COMMAND;
    return {
      source: "bundled",
      command: options.execPath ?? process.execPath,
      args: [script],
      version: manifest.version,
    };
  } catch {
    return PATH_COMMAND;
  }
}

/** How a chat names this agent, and the fix, when it doesn't start. */
export const CLAUDE_AGENT_START_HELP = {
  agent: "Claude Code's chat agent",
  install: CLAUDE_AGENT_INSTALL,
  signedOut:
    "Claude Code isn't logged in. Run claude in a terminal and log in, then send your message again.",
} as const;

/** What the agent did when asked to `initialize`: the doctor's check (#933). */
export type ClaudeAgentAnswer =
  | { readonly kind: "answered"; readonly agent: string | null }
  | { readonly kind: "not_started"; readonly exit: AgentExit; readonly stderr: string | null }
  | { readonly kind: "silent"; readonly afterMs: number };

const initializeAnswerSchema = z.object({
  id: z.literal(0),
  result: z.looseObject({
    agentInfo: z.looseObject({ name: z.string(), version: z.string() }).optional(),
  }),
});

/**
 * Starts the agent, sends ACP `initialize`, and stops it once it answers.
 * Nothing is sent to Claude: `initialize` needs no login.
 */
export function probeClaudeAgent(
  resolved: ClaudeAgentCommand,
  options: { readonly env: NodeJS.ProcessEnv; readonly cwd: string; readonly timeoutMs?: number },
): Promise<ClaudeAgentAnswer> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return new Promise((settle) => {
    const child = spawn(resolved.command, [...resolved.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (answer: ClaudeAgentAnswer): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      settle(answer);
    };
    const timer = setTimeout(() => finish({ kind: "silent", afterMs: timeoutMs }), timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      for (let at = stdout.indexOf("\n"); at >= 0; at = stdout.indexOf("\n")) {
        const line = stdout.slice(0, at);
        stdout = stdout.slice(at + 1);
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const answer = initializeAnswerSchema.safeParse(parsed);
        if (answer.success) {
          const info = answer.data.result.agentInfo;
          finish({ kind: "answered", agent: info ? `${info.name} ${info.version}` : null });
        }
      }
    });
    child.once("error", (error) => {
      if (child.pid === undefined) {
        finish({
          kind: "not_started",
          exit: { kind: "spawn_failed", message: error.message },
          stderr: null,
        });
      }
    });
    child.once("exit", (code, signal) => {
      const tail = stderr.trim().split("\n").at(-1) ?? "";
      finish({ kind: "not_started", exit: { kind: "exited", code, signal }, stderr: tail || null });
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
      })}\n`,
    );
  });
}
