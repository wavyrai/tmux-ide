/**
 * A sent text arrives as written. A `;` that ends an argument ends the command
 * for tmux, so a text that ends with one has to be told apart from that.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  _setExecutor as setBridgeExecutor,
  killSession,
  sendKeys,
  sendLiteral,
  setPaneOption,
  setPaneTitle,
  setSessionEnvironment,
  splitPane,
} from "@tmux-ide/tmux-bridge";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sendCommand, sendLiteralToPane, sendText } from "../../widgets/lib/pane-comms.ts";
import { tmuxCommandLine } from "../tmux-command-line.ts";
import { createDetachedSession } from "../tmux-session-start.ts";
import { WorkspaceMultiplexerAuthority } from "../workspace-multiplexer-verbs.ts";
import { WorkspaceRegistry } from "../workspace-registry.ts";

const TEXTS = [
  "a;",
  ";",
  ";;;",
  "a\\;",
  "\\;",
  "\\\\;",
  "-a",
  "-a;",
  "--",
  "--;",
  "-- ;",
  "a;b",
  "x\n;",
  "a; ",
  "it's;",
];

describe("a sent text", () => {
  let root = "";
  let input = "";
  let pane = "";
  let restore = (): void => undefined;
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", join(root, "s"), "-f", "/dev/null", ...args], {
      encoding: "utf8",
    }).trim();

  beforeAll(async () => {
    root = realpathSync(mkdtempSync("/tmp/tmux-semicolon-"));
    input = join(root, "input");
    pane = tmux(
      "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      `stty raw -echo; : > '${input}'; exec cat >> '${input}'`,
    );
    await vi.waitFor(() => readFileSync(input), 5_000);
    const run = (_: string, args: string[]) => tmux(...args);
    // The panel's helper goes through the one entry that starts tmux, to the server of $TMUX.
    vi.stubEnv("TMUX", `${join(root, "s")},1,0`);
    const undo = [setBridgeExecutor(run as never), () => vi.unstubAllEnvs()];
    restore = () => undo.splice(0).forEach((put) => put());
  });
  afterAll(() => {
    restore();
    tmux("kill-server");
    rmSync(root, { recursive: true, force: true });
  });

  const arrived = async (send: () => void, wanted: string) => {
    writeFileSync(input, "");
    send();
    // A mark after it: what is missing by then does not come.
    tmux("send-keys", "-t", pane, "-l", "<end>");
    await vi.waitFor(() => expect(readFileSync(input, "utf8")).toContain("<end>"), 5_000);
    expect(readFileSync(input, "utf8")).toBe(`${wanted}<end>`);
  };

  it.each(TEXTS)("%j arrives as written", async (text) => {
    await arrived(() => sendText("", pane, text), text);
    await arrived(() => sendLiteralToPane("", pane, text), text);
    await arrived(() => void sendCommand("", pane, text), `${text}\r`);
    await arrived(() => sendKeys(pane, text, { enter: false }), text);
    await arrived(() => sendLiteral(pane, text), `${text}\r`);
    // The daemon gives tmux a command line, with one-shot buffers.
    const line = (...args: string[]) => tmux("if-shell", "-F", "1", tmuxCommandLine(args));
    await arrived(() => void line("send-keys", "-t", pane, "-l", "--", text), text);
    await arrived(
      () =>
        void line(
          "set-buffer",
          "-b",
          "b",
          "--",
          text,
          ";",
          "paste-buffer",
          "-dr",
          "-b",
          "b",
          "-t",
          pane,
        ),
      text,
    );
  });

  it("so do a session, folder, title and values given to the bridge", () => {
    const folder = join(root, "work;");
    mkdirSync(folder);
    const run = (_: string, args: string[]) => tmux(...args);
    const undo = setBridgeExecutor(run as never);
    vi.stubEnv("TMUX", `${join(root, "s")},1,0`);
    try {
      createDetachedSession("api", root);
      const first = createDetachedSession("api;", folder);
      const second = splitPane(first, "vertical", folder, 50);
      const read = (target: string, format: string) =>
        tmux("display-message", "-p", "-t", target, format);
      for (const id of [first, second])
        expect(read(id, "#{session_name} #{pane_start_path}")).toBe(`api; ${folder}`);
      setPaneTitle(first, "title;");
      setPaneOption(first, "@value", "value;");
      setSessionEnvironment("api;", "KEY", "secret;");
      expect(read(first, "#{pane_title} #{@value}")).toBe("title; value;");
      expect(tmux("show-environment", "-t", first, "KEY")).toBe("KEY=secret;");
      // Not the session that has the same name without it.
      expect(killSession("api;")).toEqual({ stopped: true, reason: null });
      const names = () => tmux("list-sessions", "-F", "#{session_name}").split("\n");
      expect(names()).toContain("api");
      expect(names()).not.toContain("api;");
      killSession("api");
    } finally {
      vi.unstubAllEnvs();
      undo();
    }
  });

  // Without `io`: what a daemon uses that started before tmux.
  it("arrives as written through the daemon's own send too, and so does a name", async () => {
    restore();
    const session = tmux("display-message", "-p", "-t", pane, "#{session_name}");
    tmux("set-option", "-p", "-t", pane, "@tmux_ide_pane_id", "pane.target");
    const registry = new WorkspaceRegistry({
      dir: join(root, "registry"),
      listSessions: () => [session],
    });
    registry.add({ name: "live", sessionName: session, projectDir: root });
    const daemon = randomUUID();
    const authority = new WorkspaceMultiplexerAuthority({
      daemonInstanceId: daemon,
      registry,
      tmuxAuthority: {
        executablePath: execFileSync("which", ["tmux"], { encoding: "utf8" }).trim(),
        socketSelector: { kind: "path", path: join(root, "s") },
      },
    });
    const windowId = tmux("display-message", "-p", "-t", pane, "#{window_id}");
    authority.adoptPaneInventory([
      { sessionName: session, runtimePaneId: pane, windowId, semanticPaneId: "pane.target" },
    ]);
    const request = (intent: Record<string, unknown>) => ({
      operationId: randomUUID(),
      expectedDaemonInstanceId: daemon,
      intent: { workspaceName: "live", ...intent } as never,
    });
    for (const text of TEXTS)
      for (const submit of [true, false]) {
        writeFileSync(input, "");
        await authority.sendToPane(
          request({
            verb: "workspace.pane.send",
            semanticPaneId: "pane.target",
            origin: "cli",
            text,
            submit,
          }),
        );
        tmux("send-keys", "-t", pane, "-l", "<end>");
        await vi.waitFor(() => expect(readFileSync(input, "utf8")).toContain("<end>"), 5_000);
        const wanted = submit ? `${text.replaceAll("\n", "\r")}\r` : text;
        expect(readFileSync(input, "utf8")).toBe(`${wanted}<end>`);
      }
    await authority.mutate(
      request({
        verb: "workspace.rename",
        scope: "window",
        target: { by: "pane", semanticPaneId: "pane.target" },
        name: "build;",
      }),
    );
    expect(tmux("display-message", "-p", "-t", pane, "#{window_name}")).toBe("build;");
  });
});
