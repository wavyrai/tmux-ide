import { spawn } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";

/**
 * Which kind of Claude login the user's own `claude` CLI has (owner decision,
 * 30 Nov 2026): chats use whatever login the CLI has and say which kind it is.
 * We read `claude auth status --json` with the agent's environment and keep the
 * kind and plan only, never the email or the organisation.
 */

/** The contract owns the shape (`ChatLoginReport`); this module only produces it. */
export type { ChatLoginReport as LoginReport } from "@tmux-ide/contracts";
import type { ChatLoginReport as LoginReport } from "@tmux-ide/contracts";

const authStatusSchema = z.looseObject({
  loggedIn: z.boolean().optional(),
  authMethod: z.string().nullish(),
  apiKeySource: z.string().nullish(),
  apiProvider: z.string().nullish(),
  subscriptionType: z.string().nullish(),
});

const API_KEY_METHODS = new Set(["apikey", "anthropicapikey", "anthropicauthtoken"]);
const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
};

const squash = (value: string): string => value.toLowerCase().replace(/[\s_.-]+/g, "");

export function unknownLogin(reason: string): LoginReport {
  return { kind: "unknown", reason, label: "Claude login unknown" };
}

function planLabel(plan: string): string {
  const words = plan
    .split(/[\s_-]+/)
    .filter((word) => word.length > 0)
    .filter((word, index, all) => {
      const lower = word.toLowerCase();
      if (index === 0 && lower === "claude") return false;
      return !(index === all.length - 1 && lower === "subscription");
    })
    .map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
  return words.length === 0 ? "Claude subscription" : `Claude ${words.join(" ")} subscription`;
}

export function parseClaudeAuthStatus(value: unknown): LoginReport {
  const parsed = authStatusSchema.safeParse(value);
  if (!parsed.success) return unknownLogin("unreadable auth status");
  const status = parsed.data;
  const provider = status.apiProvider ? squash(status.apiProvider) : null;
  if (provider !== null && provider !== "firstparty") {
    return {
      kind: "cloud_provider",
      provider,
      label: PROVIDER_LABELS[provider] ?? status.apiProvider!,
    };
  }
  const keySource = status.apiKeySource ? squash(status.apiKeySource) : null;
  if (
    (status.authMethod && API_KEY_METHODS.has(squash(status.authMethod))) ||
    (keySource !== null && keySource !== "none")
  ) {
    return { kind: "api_key", label: "Claude API key" };
  }
  if (status.loggedIn === false) return { kind: "signed_out", label: "Signed out" };
  if (status.subscriptionType) {
    return {
      kind: "subscription",
      plan: status.subscriptionType,
      label: planLabel(status.subscriptionType),
    };
  }
  if (status.loggedIn === true)
    return { kind: "subscription", plan: null, label: "Claude subscription" };
  return unknownLogin("auth status names no login");
}

export interface ProbeClaudeLoginOptions {
  readonly command?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/**
 * Where the `claude` CLI installs itself, after the PATH: the native
 * installer's `~/.local/bin`, the older local install, and Homebrew. A
 * daemon started by launchd or the app has a short PATH that often has
 * none of them, and the user's own shell finds `claude` in one (#929 C4).
 */
export function claudeCommands(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim();
  const installs = home
    ? [join(home, ".local/bin/claude"), join(home, ".claude/local/claude")]
    : [];
  return ["claude", ...installs, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
}

/**
 * The login of the first `claude` that runs: an explicit `command`, or else
 * the PATH's, then each install place in turn. Only a command that cannot
 * be run at all moves on to the next.
 */
export async function probeClaudeLogin(options: ProbeClaudeLoginOptions): Promise<LoginReport> {
  const commands = options.command ? [options.command] : claudeCommands(options.env);
  let report: LoginReport = unknownLogin("claude CLI not found");
  for (const command of commands) {
    report = await probeOnce(command, options);
    if (!(report.kind === "unknown" && report.reason.startsWith(NOT_RUNNABLE))) return report;
  }
  return report;
}

const NOT_RUNNABLE = "claude CLI not runnable";

function probeOnce(command: string, options: ProbeClaudeLoginOptions): Promise<LoginReport> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (report: LoginReport) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(report);
    };
    const child = spawn(command, ["auth", "status", "--json"], {
      env: options.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(unknownLogin(`claude auth status took over ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.on("error", (error) => finish(unknownLogin(`${NOT_RUNNABLE}: ${error.message}`)));
    child.on("close", () => {
      let json: unknown;
      try {
        json = JSON.parse(stdout);
      } catch {
        finish(unknownLogin("claude auth status printed no JSON"));
        return;
      }
      finish(parseClaudeAuthStatus(json));
    });
  });
}
