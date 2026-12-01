import { spawn } from "node:child_process";
import { z } from "zod";

/**
 * Which kind of Claude login the user's own `claude` CLI has (owner decision,
 * 30 Nov 2026): chats use whatever login the CLI has and say which kind it is.
 * We read `claude auth status --json` with the agent's environment and keep the
 * kind and plan only, never the email or the organisation.
 */

export type LoginReport =
  | { readonly kind: "subscription"; readonly plan: string | null; readonly label: string }
  | { readonly kind: "api_key"; readonly label: string }
  | { readonly kind: "cloud_provider"; readonly provider: string; readonly label: string }
  | { readonly kind: "signed_out"; readonly label: string }
  | { readonly kind: "unknown"; readonly reason: string; readonly label: string };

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

function unknown(reason: string): LoginReport {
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
  if (!parsed.success) return unknown("unreadable auth status");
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
  return unknown("auth status names no login");
}

export interface ProbeClaudeLoginOptions {
  readonly command?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export function probeClaudeLogin(options: ProbeClaudeLoginOptions): Promise<LoginReport> {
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
    const child = spawn(options.command ?? "claude", ["auth", "status", "--json"], {
      env: options.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(unknown(`claude auth status took over ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 64 * 1024) stdout += chunk;
    });
    child.on("error", (error) => finish(unknown(`claude CLI not runnable: ${error.message}`)));
    child.on("close", () => {
      let json: unknown;
      try {
        json = JSON.parse(stdout);
      } catch {
        finish(unknown("claude auth status printed no JSON"));
        return;
      }
      finish(parseClaudeAuthStatus(json));
    });
  });
}
