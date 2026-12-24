import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createApp, type CreateAppOptions } from "./server.ts";
import { AuthService } from "../lib/auth/auth-service.ts";
import type { AuthConfig } from "../lib/auth/types.ts";
import { isLoopbackAddress } from "../lib/loopback-address.ts";
import {
  accessTokenPath,
  generateAccessToken,
  writeAccessTokenFile,
} from "../lib/local-access-token.ts";

/** Read by the command center as its access token, when set. */
export const COMMAND_CENTER_TOKEN_ENV = "TMUX_IDE_COMMAND_CENTER_TOKEN";
const COMMAND_CENTER_TOKEN_FILE = "command-center-token";

export interface CommandCenterOptions {
  port?: number;
  /** Defaults to loopback. */
  hostname?: string;
  /** The access token; else `TMUX_IDE_COMMAND_CENTER_TOKEN`; else generated. */
  token?: string;
  /** Where a generated token is written (default: the state home). */
  tokenFile?: string;
  authService?: AuthService;
  authConfig?: AuthConfig;
  /** Where the startup lines go (default: console.log). */
  log?: (line: string) => void;
  /** Where the warning about a network address goes (default: console.error). */
  warn?: (line: string) => void;
}

export interface CommandCenterAccess {
  readonly hostname: string;
  /** Every /api request needs it, on loopback too. */
  readonly token: string;
  /** Set when the token was generated and written to this file. */
  readonly tokenFile: string | null;
}

/** A given token shorter than this is refused rather than served. */
export const MIN_GIVEN_TOKEN_LENGTH = 16;

export class CommandCenterTokenError extends Error {
  constructor() {
    super(
      `${COMMAND_CENTER_TOKEN_ENV} must be at least ${MIN_GIVEN_TOKEN_LENGTH} characters; ` +
        "leave it unset to have a token generated.",
    );
    this.name = "CommandCenterTokenError";
  }
}

/** `tmux-ide command-center`'s arguments as start options. */
export function commandCenterOptionsFromArgs(values: {
  readonly port?: string | undefined;
  readonly host?: string | undefined;
}): CommandCenterOptions {
  return {
    port: Number.parseInt(values.port ?? "4000", 10),
    ...(values.host ? { hostname: values.host } : {}),
  };
}

/**
 * The command center's access decision. Every bind needs a token, loopback
 * included, because any local account can reach loopback. One is generated
 * and written to a 0600 file if none is given.
 */
export function resolveCommandCenterAccess(
  options: Pick<CommandCenterOptions, "hostname" | "token" | "tokenFile">,
  env: NodeJS.ProcessEnv = process.env,
): CommandCenterAccess {
  const hostname = options.hostname ?? "127.0.0.1";
  // An empty value counts as unset; a blank or short one is refused.
  const given = options.token || env[COMMAND_CENTER_TOKEN_ENV] || null;
  if (given !== null && given.trim().length < MIN_GIVEN_TOKEN_LENGTH) {
    throw new CommandCenterTokenError();
  }
  if (given) return { hostname, token: given, tokenFile: null };
  const token = generateAccessToken();
  const tokenFile = options.tokenFile ?? accessTokenPath(COMMAND_CENTER_TOKEN_FILE);
  writeAccessTokenFile(tokenFile, token);
  return { hostname, token, tokenFile };
}

/** What the command prints at startup. It names the token file, never the token. */
export function commandCenterStartupLines(access: CommandCenterAccess, port: number): string[] {
  const host = access.hostname.includes(":") ? `[${access.hostname}]` : access.hostname;
  const lines = [`Command Center API on http://${host}:${port}`];
  if (access.tokenFile) {
    lines.push(`Access token written to ${access.tokenFile} (readable only by you).`);
    lines.push('Send it as "Authorization: Bearer <token>" on every /api request.');
  } else {
    lines.push(
      `Send the token from ${COMMAND_CENTER_TOKEN_ENV} as "Authorization: Bearer <token>" on every /api request.`,
    );
  }
  return lines;
}

/** Printed at every start on an address that other machines can reach. */
export function commandCenterNetworkWarning(address: string): string {
  return [
    `Warning: other machines can reach this API on ${address}.`,
    "The traffic and the token are not encrypted. Anyone who has the token can type into your terminals.",
    "To reach this machine from another one, use SSH instead: tmux-ide app --ssh user@host",
  ].join("\n");
}

/** The command center's app for an access decision. */
export function createCommandCenterApp(
  access: CommandCenterAccess,
  options: Pick<CommandCenterOptions, "authService" | "authConfig"> = {},
): ReturnType<typeof createApp> {
  const appOpts: CreateAppOptions = {
    remoteAccess: {
      bindHostname: access.hostname,
      localBypassToken: access.token,
      ownerToken: null,
    },
  };
  if (options.authService) appOpts.authService = options.authService;
  if (options.authConfig) appOpts.authConfig = options.authConfig;
  return createApp(appOpts);
}

export async function startCommandCenter(options: CommandCenterOptions = {}): Promise<Server> {
  const port = options.port ?? 6060;
  const log = options.log ?? ((line: string) => console.log(line));
  const access = resolveCommandCenterAccess(options);
  const app = createCommandCenterApp(access, options);

  const listener = getRequestListener(app.fetch);
  const server = createServer(listener);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, access.hostname, () => {
      server.off("error", reject);
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      // The bound address, not the given name: a name can resolve to any address.
      const bound = typeof address === "object" && address ? address.address : access.hostname;
      if (!isLoopbackAddress(bound))
        (options.warn ?? ((line: string) => console.error(line)))(
          commandCenterNetworkWarning(bound),
        );
      for (const line of commandCenterStartupLines(access, boundPort)) log(line);
      resolve(server);
    });
  });
}
