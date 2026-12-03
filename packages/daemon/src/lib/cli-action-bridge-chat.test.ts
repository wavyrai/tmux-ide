import { describe, expect, it, vi } from "vitest";

import {
  DAEMON_WIRE_PROTOCOL_VERSION,
  type CanonicalDaemonInfo,
  type WorkspaceChatCreateArguments,
} from "@tmux-ide/contracts";

import {
  __setCliActionBridgeDepsForTests,
  CliActionInvocationError,
  tryDispatchAction,
} from "./cli-action-bridge.ts";
import { createApp } from "../command-center/server.ts";
import type { ChatPaneBackend } from "../command-center/actions/handlers/workspace-chat-create.ts";

/** `tmux-ide action run workspace.chat.create` (#922): the CLI bridge's half. */

const INSTANCE = "20000000-0000-4000-8000-000000000002";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const CANONICAL: CanonicalDaemonInfo = {
  pid: process.pid,
  port: 6060,
  protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
  productVersion: "2.9.30",
  instanceId: INSTANCE,
  startedAt: "2026-12-02T00:00:00.000Z",
  bindHostname: "127.0.0.1",
  authToken: "owner-only-token",
};
const INPUT: WorkspaceChatCreateArguments = {
  target: { pane: "%3" },
  harness: "claude-code",
  placement: "right",
};
const RESULT = {
  chatId: "chat_AbCdEf012_-9",
  pane: "%9",
  session: "$1",
  window: "@2",
  semanticPaneId: "pane.chat",
};

describe("the CLI bridge and workspace.chat.create", () => {
  it("passes the owner gate with an operation id of its own and reaches the chat panes", async () => {
    const calls: Array<Parameters<ChatPaneBackend["create"]>[0]> = [];
    const app = createApp({
      remoteAccess: { ownerToken: "owner-only-token" },
      daemonIdentity: {
        productVersion: "2.9.30",
        instanceId: INSTANCE,
        startedAt: "2026-12-02T00:00:00.000Z",
      },
      chatPaneBackend: {
        create: async (request) => {
          calls.push(request);
          return RESULT;
        },
      },
    });
    const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      app.request(typeof input === "string" ? input : input.toString(), init),
    );
    const restore = __setCliActionBridgeDepsForTests({
      fetch: fetch as typeof globalThis.fetch,
      readCanonicalDaemonInfo: () => CANONICAL,
      isCanonicalDaemonAlive: async () => true,
    });
    try {
      await expect(
        tryDispatchAction("workspace.chat.create", INPUT, { autostart: false }),
      ).resolves.toEqual(RESULT);
    } finally {
      restore();
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.operationId).toMatch(UUID);
    expect(calls[0]!.intent).toEqual(INPUT);
  });

  it("says what the daemon said when it refuses before running the action", async () => {
    const create = vi.fn();
    const app = createApp({
      remoteAccess: { ownerToken: "owner-only-token" },
      daemonIdentity: {
        productVersion: "2.9.30",
        instanceId: INSTANCE,
        startedAt: "2026-12-02T00:00:00.000Z",
      },
      chatPaneBackend: { create },
    });
    const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      app.request(typeof input === "string" ? input : input.toString(), init),
    );
    const restore = __setCliActionBridgeDepsForTests({
      fetch: fetch as typeof globalThis.fetch,
      readCanonicalDaemonInfo: () => ({ ...CANONICAL, authToken: "not-the-owner" }),
      isCanonicalDaemonAlive: async () => true,
    });
    try {
      const refused = await tryDispatchAction("workspace.chat.create", INPUT, {
        autostart: false,
        reportGuardRefusal: true,
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CliActionInvocationError);
      expect((refused as CliActionInvocationError).message).toBe("A daemon credential is required");
      expect((refused as CliActionInvocationError).details).toEqual({ status: 401 });
    } finally {
      restore();
    }
    expect(fetch).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
  });

  it("passes a guard's 4xx words on, and treats a 5xx as no answer (#922 review N2)", async () => {
    for (const [status, refused] of [
      [400, true],
      [499, true],
      [500, false],
      [503, false],
    ] as const) {
      const fetch = vi.fn(async () => Response.json({ error: "Guard says no" }, { status }));
      const restore = __setCliActionBridgeDepsForTests({
        fetch: fetch as typeof globalThis.fetch,
        readCanonicalDaemonInfo: () => CANONICAL,
        isCanonicalDaemonAlive: async () => true,
      });
      try {
        const outcome = await tryDispatchAction("workspace.chat.create", INPUT, {
          autostart: false,
          reportGuardRefusal: true,
        }).catch((error: unknown) => error);
        if (refused) {
          expect(outcome, String(status)).toBeInstanceOf(CliActionInvocationError);
          expect((outcome as CliActionInvocationError).message).toBe("Guard says no");
          expect(fetch, String(status)).toHaveBeenCalledOnce();
        } else {
          expect(outcome, String(status)).toBeNull();
        }
      } finally {
        restore();
      }
    }
  });

  it("leaves config set its local fallback: a guard's refusal is still null there (#922 PM)", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: "A daemon credential is required" }, { status: 401 }),
    );
    const restore = __setCliActionBridgeDepsForTests({
      fetch: fetch as typeof globalThis.fetch,
      readCanonicalDaemonInfo: () => CANONICAL,
      isCanonicalDaemonAlive: async () => true,
    });
    try {
      await expect(
        tryDispatchAction("config.set", { path: "name", value: "demo" }, { autostart: false }),
      ).resolves.toBeNull();
      await expect(
        tryDispatchAction("workspace.chat.create", INPUT, { autostart: false }),
      ).resolves.toBeNull();
    } finally {
      restore();
    }
  });

  it("keeps one operation id and one deadline long enough for an agent to start", async () => {
    vi.useFakeTimers();
    const requests: RequestInit[] = [];
    let settle: ((response: Response) => void) | null = null;
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(init ?? {});
      const signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("deadline")), { once: true });
        if (requests.length === 1) {
          setTimeout(() => reject(new Error("connection lost after commit")), 20_000);
        } else {
          settle = resolve;
        }
      });
    });
    const restore = __setCliActionBridgeDepsForTests({
      fetch: fetch as typeof globalThis.fetch,
      readCanonicalDaemonInfo: () => CANONICAL,
      isCanonicalDaemonAlive: async () => true,
    });
    try {
      const dispatched = tryDispatchAction("workspace.chat.create", INPUT, { autostart: false });
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(requests[1]!.signal?.aborted).toBe(false);
      settle!(Response.json({ ok: true, result: RESULT }));
      await expect(dispatched).resolves.toEqual(RESULT);
      expect(requests[1]!.signal).toBe(requests[0]!.signal);
      const ids = requests.map((request) =>
        new Headers(request.headers).get("x-tmux-ide-operation-id"),
      );
      expect(ids[0]).toMatch(UUID);
      expect(ids[1]).toBe(ids[0]);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it("gives up once the minute is over", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("deadline")), {
            once: true,
          });
        }),
    );
    const restore = __setCliActionBridgeDepsForTests({
      fetch: fetch as typeof globalThis.fetch,
      readCanonicalDaemonInfo: () => CANONICAL,
      isCanonicalDaemonAlive: async () => true,
    });
    try {
      const dispatched = tryDispatchAction("workspace.chat.create", INPUT, { autostart: false });
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(dispatched).resolves.toBeNull();
    } finally {
      restore();
      vi.useRealTimers();
    }
  });
});
