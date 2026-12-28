import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACTION_NAMES } from "@tmux-ide/contracts";
import { ACTION_ACCESS, ROUTE_ACCESS, SOCKET_ACCESS } from "./access-decisions.ts";
import { mountTerminalNativeBackingRoute } from "./resources/terminal-native-backing-route.ts";
import { createApp } from "./server.ts";

/**
 * The live test asks a running daemon the same. This one is for the unit run,
 * so that a new route without a decision fails there too.
 */
it("has a decision for every route and action of the daemon, and none for others", () => {
  const unused = () => {
    throw new Error("Only the routes are read here");
  };
  // With each part that `createApp` leaves out when its option is missing.
  // A new option that adds a route goes here too: only the live test sees it otherwise.
  const app = createApp({
    remoteAccess: { ownerToken: "owner-token" },
    tmuxServerOwners: { withOwner: unused } as never,
    uploads: {},
  });
  // Every line of the daemon that touches its app. Whoever adds a route there names it here.
  const daemon = readFileSync(new URL("../lib/daemon-embed.ts", import.meta.url), "utf8");
  const uses = daemon
    .slice(daemon.indexOf("const app = createApp("))
    .split("\n")
    .filter((line) => /(?<![\w-])app(?![\w-])/u.test(line) && !/^\s*(?:\/\/|\*)/u.test(line))
    .map((line) => line.trim());
  expect(uses).toEqual([
    "const app = createApp({",
    "mountTerminalNativeBackingRoute(app, {",
    'app.get("/api/daemon/health", (c: { json: (body: unknown, status?: number) => Response }) => {',
    "const server = createServer(getRequestListener(app.fetch));",
    "inspectHttp?.({ app, server });",
  ]);
  mountTerminalNativeBackingRoute(app, {
    ownerToken: "owner-token",
    generation: "",
    resolveSession: unused,
    capture: unused,
  });
  const routes = [
    ...app.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path}`),
    "GET /api/daemon/health",
  ];
  // Middleware may not answer for a route: these only pass on or refuse.
  expect(
    [...new Set(app.routes.filter((r) => r.method === "ALL").map((r) => r.path))].sort(),
  ).toEqual([
    "/*",
    "/api/*",
    "/api/v1/automation/*",
    "/api/v1/tmux-servers",
    "/api/v1/tmux-servers/*",
  ]);
  const decided = Object.keys(ROUTE_ACCESS);
  expect({
    routesWithoutDecision: routes.filter((route) => !decided.includes(route)),
    decisionsWithoutRoute: decided.filter((route) => !routes.includes(route)),
  }).toEqual({ routesWithoutDecision: [], decisionsWithoutRoute: [] });
  expect(Object.keys(ACTION_ACCESS).sort()).toEqual([...ACTION_NAMES].sort());
});

/**
 * The live test follows the tables, so it can't tell a wrong decision from a
 * right one. These lists are a second, written-out opinion: whoever opens
 * something to a Read-only device changes it in two places.
 */
describe("what a Read-only device may do", () => {
  const readable = Object.entries(ROUTE_ACCESS)
    .filter(([, decision]) => decision === "read")
    .map(([route]) => route.replace("/api/v1/tmux-servers/:serverId/:generation", "SERVER"))
    .sort();

  it("is exactly this over HTTP", () => {
    expect(readable).toEqual([
      "GET /api/daemon/health",
      "GET /api/events",
      "GET /api/project/:name",
      "GET /api/project/:name/application-shell",
      "GET /api/project/:name/change-diff",
      "GET /api/project/:name/changes",
      "GET /api/project/:name/events",
      "GET /api/project/:name/missions",
      "GET /api/project/:name/panes",
      "GET /api/project/:name/stream",
      "GET /api/project/:name/terminal-native-backing/:pane",
      "GET /api/project/:name/terminal-runtime-inventory",
      "GET /api/resources/fleet-catalog",
      "GET /api/resources/fleet-preview",
      "GET /api/resources/workspace-catalog",
      "GET /api/sessions",
      "GET /api/v1/tmux-servers",
      "GET /health",
      "GET /healthz",
      "GET /identity",
      "GET SERVER/application-shell/:workspaceName",
      "GET SERVER/catalog",
      "GET SERVER/interaction-events",
      "GET SERVER/inventory/:workspaceName",
      "GET SERVER/native-backing/:workspaceName/:pane",
      "GET SERVER/session-events/:workspaceName",
      "GET SERVER/sessions",
      "POST /api/resources/fleet-preview",
      "POST /api/v2/capabilities",
      "POST /api/v2/terminal/pane-streams/issue",
      "POST SERVER/history-anchor",
      "POST SERVER/pane-streams/issue",
      "POST SERVER/reader",
      "POST SERVER/reader/asset",
      "POST SERVER/split-layout/:workspaceName",
    ]);
  });

  it("is exactly this over a WebSocket", () => {
    expect(
      Object.entries(SOCKET_ACCESS)
        .filter(([, decision]) => decision === "read")
        .map(([route]) => route)
        .sort(),
    ).toEqual(["chat", "daemon-events", "pane-stream"]);
  });
});
