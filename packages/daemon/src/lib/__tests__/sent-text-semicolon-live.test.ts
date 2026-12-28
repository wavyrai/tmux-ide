/**
 * A sent text arrives as written. A `;` that ends an argument ends the command
 * for tmux, so a text that ends with one has to be told apart from that.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _setExecutor as setBridgeExecutor, sendKeys, sendLiteral } from "@tmux-ide/tmux-bridge";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  _setExecutor as setPaneExecutor,
  sendCommand,
  sendLiteralToPane,
  sendText,
} from "../../widgets/lib/pane-comms.ts";
import { tmuxCommandLine } from "../tmux-command-line.ts";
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
    root = realpathSync(mkdtempSync("/private/tmp/tmux-semicolon-"));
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
    const undo = [setPaneExecutor(run), setBridgeExecutor(run as never)];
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
