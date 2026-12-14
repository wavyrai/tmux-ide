import { describe, expect, it, vi } from "vitest";

import { createApp } from "./server.ts";

/**
 * `workspace.chat.create` starts an agent process, so it sits behind the owner
 * gate with a stable operation id (#893 review, item 1).
 */

const OWNER = "owner-capability-secret";
const OPERATION = "10000000-0000-4000-8000-000000000001";
const INTENT = { target: { pane: "%3" }, harness: "claude-code" };
const RESULT = {
  chatId: "chat_AbCdEf012_-9",
  pane: "%9",
  session: "$1",
  window: "@2",
  semanticPaneId: "pane.chat",
};

function appWith(create: ReturnType<typeof vi.fn>, token: string | null = null) {
  return createApp({
    remoteAccess: {
      bindHostname: "127.0.0.1",
      token,
      localBypassToken: OWNER,
      ownerToken: OWNER,
    },
    chatPaneBackend: { create },
  });
}

function post(
  app: ReturnType<typeof createApp>,
  headers: Record<string, string>,
): Promise<Response> {
  return app.request("http://localhost/api/v2/action/workspace.chat.create", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(INTENT),
  });
}

describe("workspace.chat.create owner gate", () => {
  it("refuses a request without the owner token and starts no chat", async () => {
    const create = vi.fn();
    const response = await post(appWith(create), { "X-Tmux-Ide-Operation-Id": OPERATION });
    expect(response.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a wrong token and the remotely shared access token", async () => {
    const create = vi.fn();
    const app = appWith(create, "remotely-shared-token");
    for (const token of ["not-the-owner", "remotely-shared-token"]) {
      const response = await post(app, {
        Authorization: `Bearer ${token}`,
        "X-Tmux-Ide-Operation-Id": OPERATION,
      });
      expect([401, 403]).toContain(response.status);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses the owner without a well-formed operation id", async () => {
    const create = vi.fn();
    const app = appWith(create);
    for (const headers of [{}, { "X-Tmux-Ide-Operation-Id": "x" }]) {
      const response = await post(app, { Authorization: `Bearer ${OWNER}`, ...headers });
      expect(response.status).toBe(400);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("admits the owner with an operation id and hands the intent to the chat panes", async () => {
    const create = vi.fn(async () => RESULT);
    const response = await post(appWith(create), {
      Authorization: `Bearer ${OWNER}`,
      "X-Tmux-Ide-Operation-Id": OPERATION,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: RESULT });
    expect(create).toHaveBeenCalledWith({
      operationId: OPERATION,
      intent: { ...INTENT, placement: "right" },
    });
  });
});
