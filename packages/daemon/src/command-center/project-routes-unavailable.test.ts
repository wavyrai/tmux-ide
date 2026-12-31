import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
} from "../lib/workspace-registry.ts";
import { createDaemonPaneInput } from "../lib/daemon-pane-input.ts";
import { _setTmuxRunner } from "./discovery.ts";
import { createApp } from "./server.ts";
import { sessionRows } from "../../test-support/session-rows.ts";

/**
 * #753 follow-up: the /api/project/:name routes found their session in a list
 * that was empty when tmux could not be asked. They then
 * answered 404 "Session not found" for a session that was still running.
 */
let dir: string;
let restore: (() => void) | null = null;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tmux-ide-project-unavailable-"));
  const registry = new WorkspaceRegistry({ dir, listSessions: () => [] });
  await registry.load();
  registry.add({ name: "alpha", projectDir: dir });
  _setDefaultWorkspaceRegistryForTests(registry);
});
afterEach(() => {
  restore?.();
  restore = null;
  _setDefaultWorkspaceRegistryForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const failing = (stderr: string) =>
  _setTmuxRunner(() => {
    throw Object.assign(new Error("Command failed: tmux"), { stderr });
  });

const routes: [method: string, path: string, body?: unknown][] = [
  ["GET", "/api/project/alpha"],
  ["GET", "/api/project/alpha/panes"],
  ["GET", "/api/project/alpha/events"],
  ["GET", "/api/project/alpha/stream"],
  ["GET", "/api/project/alpha/config"],
  ["GET", "/api/project/alpha/application-shell?version=1"],
  ["POST", "/api/project/alpha/inject", { text: "x" }],
  ["POST", "/api/project/alpha/send", { target: "a", message: "x" }],
  ["POST", "/api/project/alpha/config", {}],
  ["POST", "/api/project/alpha/restart"],
  ["POST", "/api/project/alpha/launch"],
  ["POST", "/api/project/alpha/stop"],
];

function request(method: string, path: string, body?: unknown) {
  return createApp().request(path, {
    method,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
}

describe("project routes when tmux cannot be asked (#753)", () => {
  it.each(routes)("%s %s answers 503, not 404", async (method, path, body) => {
    restore = failing("error connecting to /tmp/t.sock (Permission denied)\n");
    const response = await request(method, path, body);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "Tmux session discovery is unavailable",
      code: "tmux-unavailable",
    });
  });

  it.each(routes)("%s %s still answers 404 when no server runs", async (method, path, body) => {
    restore = failing("no server running on /tmp/t.sock\n");
    const response = await request(method, path, body);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Session not found" });
  });

  it.each(["/api/project/alpha", "/api/project/alpha/events"])(
    "GET %s still finds a session tmux reports",
    async (path) => {
      restore = _setTmuxRunner(() => sessionRows({ name: "alpha", dir }));
      const response = await request("GET", path);
      expect(response.status).toBe(200);
    },
  );
});

describe("project routes that type into a pane", () => {
  const PANE = "%1\t0\tShell\tzsh\t80\t24\t1\tlead\tMain\t";
  const typing: [path: string, body: object, answer: object][] = [
    [
      "/api/project/alpha/send",
      { target: "Main", message: "x" },
      {
        ok: true,
        session: "alpha",
        target: { paneId: "%1", name: "Main", title: "Shell", role: "lead" },
        busyStatus: "idle",
      },
    ],
    ["/api/project/alpha/inject", { text: "x", sendEnter: true }, { ok: true }],
  ];
  /** The routes, with a tmux that answers to `send-keys` what `next` gives. */
  function rig() {
    const state = {
      noInput: "",
      panes: null as TmuxAnswer | null,
      next: [] as TmuxAnswer[],
      wait: 0,
    };
    const sent: string[] = [];
    const paneInput = createDaemonPaneInput({
      ask: async (args) => {
        if (args.includes("list-panes"))
          return state.panes ?? { answer: "output", output: `${PANE}\t${state.noInput}\n` };
        sent.push(args.at(-1)!);
        return state.next.shift() ?? { answer: "output", output: "" };
      },
    });
    const app = createApp({
      paneInput,
      readSessions: async () => {
        await new Promise((resolve) => setTimeout(resolve, state.wait));
        return [{ name: "alpha", dir, panes: [] }];
      },
    });
    const post = async (path: string, body: object, signal?: AbortSignal) => {
      const headers = { "content-type": "application/json" };
      const init = { method: "POST", body: JSON.stringify(body), headers, signal };
      const answer = await app.request(path, init);
      return { status: answer.status, body: await answer.json() };
    };
    return { state, sent, post };
  }
  const ok: TmuxAnswer = { answer: "output", output: "" };
  const failed = (code: "TMUX_TIMEOUT" | "TMUX_UNAVAILABLE"): TmuxAnswer => ({
    answer: "unknown",
    error: new TmuxError("tmux said so", code),
  });

  it.each(typing)("%s answers as before, and refuses a pane in a tmux mode", async (...given) => {
    const [path, body, answer] = given;
    const { state, sent, post } = rig();
    expect(await post(path, body)).toEqual({ status: 200, body: answer });
    expect(sent.splice(0)).toEqual(["x", "Enter"]);
    state.noInput = "pane_in_mode";
    expect(await post(path, body)).toEqual({
      status: 409,
      body: { error: expect.stringContaining("Nothing was sent") },
    });
    expect(sent).toEqual([]);
  });

  it.each(typing)("%s says what did and didn't arrive", async (path, body) => {
    const { state, sent, post } = rig();
    const said = async (...next: TmuxAnswer[]) => {
      state.next = next;
      const { status, body: got } = await post(path, body);
      return [status, (got as { code?: string }).code, (got as { error: string }).error];
    };
    const text = (part: string) => expect.stringContaining(part);
    expect(await said(failed("TMUX_TIMEOUT"))).toEqual([
      409,
      "outcome-unknown",
      text("text arrived"),
    ]);
    expect(await said(ok, failed("TMUX_TIMEOUT"))).toEqual([
      ...[409, "outcome-unknown"],
      text("whether Enter arrived"),
    ]);
    expect(await said(ok, failed("TMUX_UNAVAILABLE"))).toEqual([
      ...[409, "sent-without-enter"],
      text("Enter was not sent"),
    ]);
    expect(await said(failed("TMUX_UNAVAILABLE"))).toEqual([
      500,
      undefined,
      text("Nothing was sent"),
    ]);
    expect(sent).toEqual(["x", "x", "Enter", "x", "Enter", "x"]);
  });

  it.each(typing)("%s doesn't call a pane gone when tmux can't say it", async (path, body) => {
    const { state, sent, post } = rig();
    state.panes = failed("TMUX_TIMEOUT");
    expect(await post(path, body)).toMatchObject({
      status: 503,
      body: { code: "tmux-unavailable" },
    });
    state.panes = { answer: "no-session" };
    expect(await post(path, body)).toMatchObject({
      status: 404,
      body: { error: "Pane not found" },
    });
    expect(sent).toEqual([]);
  });

  it.each(typing)("%s types for a caller who left, unless it waited long", async (path, body) => {
    const { state, sent, post } = rig();
    expect((await post(path, body, AbortSignal.abort())).status).toBe(200);
    expect(sent.splice(0)).toEqual(["x", "Enter"]);
    // Also when it waited for something else than its turn.
    state.wait = 1_100;
    expect((await post(path, body, AbortSignal.abort())).status).toBe(408);
    expect(sent).toEqual([]);
  });
});
