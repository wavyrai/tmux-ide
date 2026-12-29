import { createServer, type Server } from "node:http";
import { Hono } from "hono";
import { getRequestListener } from "@hono/node-server";
import { WebSocketServer } from "ws";
import {
  classifyIncomingBrowserRequest,
  rawHeaderValues,
  secretMatches,
} from "../command-center/browser-origin-policy.ts";
import {
  accessTokenPath,
  generateAccessToken,
  writeAccessTokenFile,
} from "../lib/local-access-token.ts";
import { handlePtyWebSocket, shutdownPtyBridges } from "./ws-route.ts";

const DEFAULT_PORT = 6070;
export const SERVER_BIND_HOST = "127.0.0.1";

export interface StartedTmuxIdeServer {
  port: number;
  server: Server;
  close(): Promise<void>;
}

export function resolvePort(port?: number): number {
  const raw = port ?? Number.parseInt(process.env.TMUX_IDE_PORT ?? String(DEFAULT_PORT), 10);
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(`Invalid server port: ${String(port ?? process.env.TMUX_IDE_PORT)}`);
  }
  return raw;
}

export function createApp(): Hono {
  const app = new Hono();

  app.get("/", (c) => c.text("tmux-ide server"));
  app.get("/health", (c) => c.json({ ok: true }));

  return app;
}

import { ALLOW_DEPRECATED_FLAG } from "./deprecated-server-args.ts";
import { acceptUpgrade, terminalIdFromUrl } from "../lib/accept-upgrade.ts";

export {
  ALLOW_DEPRECATED_FLAG,
  deprecatedServerArgv,
  deprecatedServerOptions,
  type DeprecatedServerArgs,
} from "./deprecated-server-args.ts";
const SERVER_TOKEN_FILE = "server-token";

export class DeprecatedServerRefusedError extends Error {
  constructor() {
    super(
      `\`tmux-ide server\` is deprecated and starts only with ${ALLOW_DEPRECATED_FLAG}. ` +
        "Use `tmux-ide --headless` for the supported daemon.",
    );
    this.name = "DeprecatedServerRefusedError";
  }
}

/**
 * The `tmux-ide server` entry point. It starts only when asked explicitly,
 * and every `/ws/pty` upgrade must carry a token generated for this start,
 * written to a file only this user can read.
 */
export async function startDeprecatedServer(options: {
  readonly allowDeprecated: boolean;
  readonly port?: number;
  readonly tokenFile?: string;
  readonly log?: (line: string) => void;
}): Promise<StartedTmuxIdeServer & { readonly tokenFile: string }> {
  if (!options.allowDeprecated) throw new DeprecatedServerRefusedError();
  const log = options.log ?? ((line: string) => console.log(line));
  const token = generateAccessToken();
  const tokenFile = options.tokenFile ?? accessTokenPath(SERVER_TOKEN_FILE);
  writeAccessTokenFile(tokenFile, token);
  const running = await start(options.port, { token });
  log(`Access token written to ${tokenFile} (readable only by you).`);
  log('Send it as "Authorization: Bearer <token>" on every /ws/pty upgrade.');
  return { ...running, tokenFile };
}

/** Only the Authorization header: a `?token=` in the URL is never read. */
function bearerToken(req: import("node:http").IncomingMessage): string | null {
  const authorizations = rawHeaderValues(req, "authorization");
  if (authorizations.length > 1) return null;
  const header = authorizations[0];
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

export async function start(
  port: number | undefined,
  options: { readonly token: string },
): Promise<StartedTmuxIdeServer> {
  if (!options.token) throw new TypeError("The deprecated server requires an access token");
  const resolvedPort = resolvePort(port);
  const app = createApp();
  const server = createServer(getRequestListener(app.fetch));
  const ptyWss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    // Node leaves the raw socket to us; without a listener a reset ends the process.
    socket.on("error", () => socket.destroy());
    // Not a URL parser: it throws on a target such as `http://[::1`.
    const match = (req.url ?? "").split("?", 1)[0]!.match(/^\/ws\/pty\/([^/]+)$/);

    if (!match) {
      socket.destroy();
      return;
    }
    // This deprecated server spawns a shell per socket: no web page may open
    // one, and every caller needs this start's token.
    if (classifyIncomingBrowserRequest(req, SERVER_BIND_HOST) !== "not-browser") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    if (!secretMatches(bearerToken(req), options.token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }

    const id = terminalIdFromUrl(match[1] ?? "");
    if (id === null) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    acceptUpgrade(ptyWss, req, socket, head, (ws) => {
      handlePtyWebSocket(ws, id);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(resolvedPort, SERVER_BIND_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  console.warn(
    "[tmux-ide] `tmux-ide server` is deprecated; use `tmux-ide --headless` for the supported daemon.",
  );
  console.log(`tmux-ide server listening on http://${SERVER_BIND_HOST}:${resolvedPort}`);

  return {
    port: resolvedPort,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        shutdownPtyBridges();
        ptyWss.close();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
