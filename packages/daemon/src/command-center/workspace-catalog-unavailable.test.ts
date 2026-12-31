import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../lib/workspace-registry.ts";
import { _setTmuxRunner, readLiveSessionSummariesOf, readSessionsOf } from "./discovery.ts";
import { createApp } from "./server.ts";
import { sessionRows } from "../../test-support/session-rows.ts";

let dir: string;
let registry: WorkspaceRegistry;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tmux-ide-catalog-unavailable-"));
  registry = new WorkspaceRegistry({ dir, listSessions: () => [] });
  await registry.load();
  _setDefaultWorkspaceRegistryForTests(registry);
});
afterEach(() => {
  _setDefaultWorkspaceRegistryForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("workspace catalog when tmux cannot be asked (#753)", () => {
  it.each(["2", "3"])("version %s answers 503, not an empty session list", async (version) => {
    const app = createApp({ catalogLiveSessions: () => null });
    const response = await app.request(`/api/resources/workspace-catalog?version=${version}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "Tmux session discovery is unavailable",
      code: "tmux-unavailable",
    });
  });

  it.each(["2", "3"])("version %s still lists a server with no sessions", async (version) => {
    const app = createApp({ catalogLiveSessions: () => [] });
    const response = await app.request(`/api/resources/workspace-catalog?version=${version}`);
    expect(response.status).toBe(200);
    expect((await response.json()).liveSessions).toEqual([]);
  });

  it.each([
    [false, 503],
    [true, 200],
  ])("goes by the server's process when tmux refuses: gone %s", async (gone, status) => {
    const refuse = async () => {
      throw Object.assign(new Error("tmux failed"), { stderr: "no server running on /tmp/s\n" });
    };
    const app = createApp({
      catalogLiveSessions: () => readLiveSessionSummariesOf(refuse, async () => gone),
    });
    const response = await app.request("/api/resources/workspace-catalog?version=3");
    expect(response.status).toBe(status);
  });

  it("lists the workspaces of the moment that tmux answered", async () => {
    let answer!: (sessions: []) => void;
    const app = createApp({
      catalogLiveSessions: () => new Promise((resolve) => (answer = resolve)),
    });
    const asked = app.request("/api/resources/workspace-catalog?version=3");
    await vi.waitFor(() => expect(answer).toBeDefined());
    registry.add({ name: "later", sessionName: "later", projectDir: dir, ideConfigPath: null });
    answer([]);
    const { intents } = await (await asked).json();
    // The projects of whoever runs this test are in the list too.
    const workspaces = intents.filter(({ source }: { source: string }) => source === "workspace");
    expect(workspaces).toMatchObject([{ workspaceName: "later" }]);
  });

  it("doesn't take a socket that another server has now for no sessions", async () => {
    const replaced = async () => {
      throw new TypeError("Unix socket authority changed before use");
    };
    expect(await readLiveSessionSummariesOf(replaced, async () => true)).toBeNull();
  });

  // A host that injects no catalog reads tmux through discovery's own client.
  describe("without an injected catalog", () => {
    let restore: (() => void) | null = null;
    afterEach(() => {
      restore?.();
      restore = null;
    });
    const failing = (stderr: string) =>
      _setTmuxRunner(() => {
        throw Object.assign(new Error("Command failed: tmux"), { stderr });
      });

    it("answers 503 when tmux cannot be asked", async () => {
      restore = failing("error connecting to /tmp/t.sock (Permission denied)\n");
      const response = await createApp().request("/api/resources/workspace-catalog?version=3");
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe("tmux-unavailable");
    });

    it("lists no sessions when no server is running", async () => {
      restore = failing("no server running on /tmp/t.sock\n");
      const response = await createApp().request("/api/resources/workspace-catalog?version=3");
      expect(response.status).toBe(200);
      expect((await response.json()).liveSessions).toEqual([]);
    });
  });

  // The legacy list the TUI reads (tool-resource-controller.ts) said "no
  // sessions" for a server it could not reach, too.
  describe("the legacy session list, /api/sessions", () => {
    let restore: (() => void) | null = null;
    afterEach(() => {
      restore?.();
      restore = null;
    });
    const failing = (stderr: string | null) =>
      _setTmuxRunner(() => {
        throw Object.assign(new Error("Command failed: tmux"), stderr === null ? {} : { stderr });
      });

    it.each([
      "error connecting to /tmp/t.sock (Permission denied)\n",
      "open terminal failed: not a terminal\n",
      null,
    ])("answers 503 when tmux cannot be asked: %s", async (stderr) => {
      restore = failing(stderr);
      const response = await createApp().request("/api/sessions");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "Tmux session discovery is unavailable",
        code: "tmux-unavailable",
      });
    });

    it("lists no sessions when no server is running", async () => {
      restore = failing("no server running on /tmp/t.sock\n");
      const response = await createApp().request("/api/sessions");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sessions: [] });
    });

    it.each([
      [true, 503, 503],
      [false, 200, 404],
    ])("goes by the server's process when tmux refuses: alive %s", async (alive, list, one) => {
      registry.add({ name: "alpha", projectDir: "/tmp/alpha" });
      const refuse = async () => {
        throw Object.assign(new Error("tmux failed"), { stderr: "no server running on /tmp/s\n" });
      };
      const app = createApp({ readSessions: () => readSessionsOf(refuse, async () => !alive) });
      expect((await app.request("/api/sessions")).status).toBe(list);
      expect((await app.request("/api/project/alpha")).status).toBe(one);
      expect((await app.request("/api/project/alpha/panes")).status).toBe(one);
    });

    it("lists the sessions tmux reports", async () => {
      registry.add({ name: "alpha", projectDir: "/tmp/alpha" });
      restore = _setTmuxRunner(() => sessionRows({ name: "alpha", dir: "/tmp/alpha" }));
      const response = await createApp().request("/api/sessions");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sessions: [{ name: "alpha", dir: "/tmp/alpha" }] });
    });
  });
});

// The legacy event stream compares the sessions every 2 s: an unreadable
// socket announced every running session as removed, and as added again once
// tmux answered (#753, review of 5f4c6694).
describe("the legacy event stream, /api/events, when tmux cannot be asked", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
    vi.useRealTimers();
  });

  it("announces no removal and no return of sessions that kept running", async () => {
    vi.useFakeTimers();
    registry.add({ name: "alpha", projectDir: "/tmp/alpha" });
    let reachable = true;
    restore = _setTmuxRunner(() => {
      if (!reachable)
        throw Object.assign(new Error("Command failed: tmux"), {
          stderr: "error connecting to /tmp/t.sock (Permission denied)\n",
        });
      return sessionRows({ name: "alpha", dir: "/tmp/alpha" });
    });
    const response = await createApp().request("/api/events");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    void (async () => {
      for (;;) {
        const next = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (next.done) return;
        text += decoder.decode(next.value);
      }
    })();
    await vi.advanceTimersByTimeAsync(10);
    expect(text).toContain("event: session_added");
    text = "";
    reachable = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(text).not.toContain("session_removed");
    reachable = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(text).not.toContain("session_added");
    await reader.cancel();
  });

  it("asks tmux no more once the client has left", async () => {
    vi.useFakeTimers();
    const readSessions = vi.fn(async () => []);
    const response = await createApp({ readSessions }).request("/api/events");
    const reader = response.body!.getReader();
    await vi.advanceTimersByTimeAsync(2_010);
    expect(readSessions).toHaveBeenCalledTimes(2);
    await reader.cancel();
    // The one that it was already waiting to do.
    await vi.advanceTimersByTimeAsync(2_000);
    const after = readSessions.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readSessions).toHaveBeenCalledTimes(after);
  });
});
