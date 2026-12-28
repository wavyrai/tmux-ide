import { describe, expect, it } from "vitest";
import { ROUTE_ACCESS, SOCKET_ACCESS } from "./access-decisions.ts";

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
