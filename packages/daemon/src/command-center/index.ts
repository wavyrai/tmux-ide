import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createApp, type CreateAppOptions } from "./server.ts";
import { AuthService } from "../lib/auth/auth-service.ts";
import type { AuthConfig } from "../lib/auth/types.ts";
import { resolveLoopbackBind } from "../lib/loopback-address.ts";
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
  /** A loopback address, or a name that resolves to nothing else; 127.0.0.1 by default. */
  hostname?: string;
  /** The access token; else `TMUX_IDE_COMMAND_CENTER_TOKEN`; else generated. */
  token?: string;
  /** Where a generated token is written (default: the state home). */
  tokenFile?: string;
  authService?: AuthService;
  authConfig?: AuthConfig;
  /** Where the startup lines go (default: console.log). */
  log?: (line: string) => void;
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

const DEFAULT_CLI_PORT = 4000;

export class CommandCenterHostError extends Error {
  constructor(host: string, requestedPort: number) {
    const port = requestedPort > 0 ? requestedPort : DEFAULT_CLI_PORT;
    super(
      [
        `command-center can't listen on ${JSON.stringify(host)}. Network access was removed because ` +
          "the traffic wasn't encrypted. It listens on this machine only.",
        "To use it from another computer, start it here without --host and open an SSH tunnel there:",
        `  ssh -N -L ${port}:127.0.0.1:${port} user@host`,
        `The API is then at http://127.0.0.1:${port} on that computer.`,
      ].join("\n"),
    );
    this.name = "CommandCenterHostError";
  }
}

/** `tmux-ide command-center`'s arguments as start options. */
export function commandCenterOptionsFromArgs(values: {
  readonly port?: string | undefined;
  readonly host?: string | undefined;
}): CommandCenterOptions {
  return {
    port: Number.parseInt(values.port ?? String(DEFAULT_CLI_PORT), 10),
    ...(values.host !== undefined ? { hostname: values.host } : {}),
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
  const requestedHost = options.hostname ?? "127.0.0.1";
  // Before the access decision, which can write a new token to disk.
  const hostname = await resolveLoopbackBind(requestedHost);
  if (hostname === null) throw new CommandCenterHostError(requestedHost, port);
  const access = resolveCommandCenterAccess({ ...options, hostname });
  const app = createCommandCenterApp(access, options);

  const listener = getRequestListener(app.fetch);
  const server = createServer(listener);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, access.hostname, () => {
      server.off("error", reject);
      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      for (const line of commandCenterStartupLines(access, boundPort)) log(line);
      resolve(server);
    });
  });
}
