import { afterEach, describe, expect, it } from "vitest";
import { _setExecutor, configureTmuxClientResolver, runTmux } from "@tmux-ide/tmux-bridge";
import { startEmbeddedDaemon } from "../daemon-embed.ts";
import { requireDaemonTmuxServer, useDaemonTmuxServer } from "../daemon-tmux-server.ts";
import { bindPlainTmux, runtimeTmuxArgs, runtimeTmuxEnvironment } from "../runtime-namespace.ts";
import { resolveWorkspacePaneTmuxAuthority } from "../workspace-pane-creation.ts";

const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
  bindPlainTmux(null);
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

function record() {
  const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  restore.push(
    configureTmuxClientResolver(() => ({ executable: "tmux", environment: {} })),
    _setExecutor(((file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      calls.push({ file, args, env: options.env });
      return "";
    }) as never),
  );
  return calls;
}

describe("a tmux call of the daemon that names no server", () => {
  it("is refused while the daemon's server is not known, and runs nothing", () => {
    const calls = record();
    requireDaemonTmuxServer();
    expect(() => runtimeTmuxArgs(["kill-session", "-t", "a"])).toThrow(/not known/u);
    expect(() => runtimeTmuxEnvironment()).toThrow(/not known/u);
    expect(() => runTmux(["kill-session", "-t", "a"])).toThrow(/not known/u);
    expect(calls).toEqual([]);
  });

  it("is refused from the first step of a daemon's start", async () => {
    // This start ends at the address, before the daemon chooses its server.
    const start = startEmbeddedDaemon({ bindHostname: "203.0.113.1", requestRestart: () => {} });
    await expect(start).rejects.toThrow(/listens on this machine only/u);
    expect(() => runtimeTmuxArgs(["list-sessions"])).toThrow(/not known/u);
  });

  it.each([
    [{ kind: "path", path: "/tmp/own/a.sock" }, ["-S", "/tmp/own/a.sock"]],
    [{ kind: "name", name: "own" }, ["-L", "own"]],
  ] as const)("goes to %j, whatever TMUX and TMUX_TMPDIR say", (socketSelector, expected) => {
    const calls = record();
    const authority = { ...resolveWorkspacePaneTmuxAuthority(), socketSelector };
    process.env.TMUX = "/tmp/other/b.sock,1,0";
    process.env.TMUX_TMPDIR = "/tmp/other";
    useDaemonTmuxServer(authority);
    runTmux(["list-sessions"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(authority.executablePath);
    expect(calls[0]!.args).toEqual([...expected, "list-sessions"]);
    expect(runtimeTmuxArgs(["list-sessions"])).toEqual([...expected, "list-sessions"]);
    for (const environment of [calls[0]!.env, runtimeTmuxEnvironment()]) {
      expect(environment.TMUX).toBeUndefined();
      expect(environment.TMUX_TMPDIR).toBeUndefined();
    }
  });

  it("keeps the server around it in a command, which binds nothing", () => {
    process.env.TMUX = "/tmp/other/b.sock,1,0";
    expect(runtimeTmuxArgs(["list-sessions"])).toEqual(["list-sessions"]);
    expect(runtimeTmuxEnvironment()).toBe(process.env);
  });
});
