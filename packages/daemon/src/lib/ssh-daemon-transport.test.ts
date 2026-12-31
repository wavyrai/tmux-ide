import { remoteTmuxIdeCommand } from "./remote-tmux-command.ts";
import { DAEMON_WIRE_PROTOCOL_VERSION } from "@tmux-ide/contracts";
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  SshConnectionError,
  openSshDaemonTransport,
  probeSshDaemonIdentity,
  RemoteDaemonHandshakeSchema,
  type SshDaemonTransportDependencies,
  type SshTransportChild,
} from "./ssh-daemon-transport.ts";

const daemon = {
  pid: 99999999,
  port: 7331,
  protocolVersion: DAEMON_WIRE_PROTOCOL_VERSION,
  productVersion: "2.9.0-beta.8",
  instanceId: "12345678-1234-4234-8234-123456789abc",
  startedAt: "2026-09-09T10:00:00.000Z",
  bindHostname: "127.0.0.1" as const,
  authToken: "private-token-never-log",
};
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.kills.push(signal);
    this.signalCode = signal;
    queueMicrotask(() => this.emit("close", null));
    return true;
  }
  finish(payload: unknown, code = 0) {
    this.stdout.write(typeof payload === "string" ? payload : JSON.stringify(payload));
    this.exitCode = code;
    this.emit("close", code);
  }
}
function fixture(payload: unknown = { version: 1, daemon }) {
  const children: FakeChild[] = [];
  const argv: string[][] = [];
  const dependencies: SshDaemonTransportDependencies = {
    spawn(args) {
      argv.push(args);
      const child = new FakeChild();
      children.push(child);
      if (children.length === 1) queueMicrotask(() => child.finish(payload));
      return child as unknown as SshTransportChild;
    },
    allocatePort: async () => 43210,
    relay: async ({ upstreamPort }) => {
      let finish!: () => void;
      const closed = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { baseUrl: `http://127.0.0.1:${upstreamPort}`, closed, dispose: finish };
    },
    probe: async () => true,
  };
  return { dependencies, children, argv };
}
describe("owned SSH daemon transport", () => {
  it.each([
    ["Host key verification failed.", 255, "ssh-host-key"],
    ["Permission denied (publickey).", 255, "ssh-authentication"],
    ["zsh: command not found: tmux-ide", 127, "remote-cli-missing"],
  ])("classifies %s without exposing stderr", async (message, exitCode, expected) => {
    const f = fixture();
    f.dependencies.spawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stderr.write(`private-banner-token ${message}`);
        child.finish("", Number(exitCode));
      });
      return child as unknown as SshTransportChild;
    };
    const error = await openSshDaemonTransport({ alias: "build" }, f.dependencies).catch(
      (error) => error,
    );
    expect(error).toBeInstanceOf(SshConnectionError);
    expect(error.code).toBe(expected);
    expect(error.retryable).toBe(false);
    expect(String(error)).not.toContain("private-banner-token");
  });
  it("uses fixed remote command and loopback forward without relaxing SSH trust", async () => {
    const f = fixture();
    const result = await openSshDaemonTransport({ alias: "work-machine" }, f.dependencies);
    expect(f.argv[0]).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ForkAfterAuthentication=no",
      "--",
      "work-machine",
      remoteTmuxIdeCommand("discover"),
    ]);
    expect(f.argv[1]).toContain("127.0.0.1:43210:127.0.0.1:7331");
    expect(f.argv[1]).toEqual(
      expect.arrayContaining([
        "ControlMaster=no",
        "ControlPath=none",
        "ForkAfterAuthentication=no",
      ]),
    );
    expect(f.argv.flat().join(" ")).not.toContain(daemon.authToken);
    expect(f.argv.flat().join(" ")).not.toContain("StrictHostKeyChecking");
    expect(result.daemon.pid).toBe(99999999); // Remote PID is data, never a local liveness check.
    expect(result.baseUrl).toBe("http://127.0.0.1:43210");
    result.dispose();
    result.dispose();
    await result.closed;
    expect(f.children[0].kills).toEqual([]);
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
  });
  it("publishes the guarded endpoint and awaits relay plus SSH retirement", async () => {
    const f = fixture();
    let retireRelay!: () => void;
    let relayDisposals = 0;
    const relayClosed = new Promise<void>((resolve) => {
      retireRelay = resolve;
    });
    f.dependencies.relay = async (options) => {
      expect(options.upstreamPort).toBe(43210);
      expect(options.expected.instanceId).toBe(daemon.instanceId);
      expect(options.expected).not.toHaveProperty("authToken");
      return {
        baseUrl: "http://127.0.0.1:45678",
        closed: relayClosed,
        dispose: () => {
          relayDisposals++;
        },
      };
    };
    f.dependencies.probe = async (baseUrl) => {
      expect(baseUrl).toBe("http://127.0.0.1:45678");
      return true;
    };
    const result = await openSshDaemonTransport({ alias: "work-machine" }, f.dependencies);
    let closed = false;
    void result.closed.then(() => {
      closed = true;
    });
    result.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
    expect(closed).toBe(false);
    expect(relayDisposals).toBe(1);
    retireRelay();
    await result.closed;
    expect(closed).toBe(true);
  });
  it("retires the owned SSH tunnel when its relay rejects a replacement identity", async () => {
    const f = fixture();
    let retireRelay!: () => void;
    const closed = new Promise<void>((resolve) => {
      retireRelay = resolve;
    });
    f.dependencies.relay = async () => ({
      baseUrl: "http://127.0.0.1:45678",
      closed,
      dispose: retireRelay,
    });
    const result = await openSshDaemonTransport({ alias: "work-machine" }, f.dependencies);
    retireRelay();
    await result.closed;
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
    expect(f.children[0].kills).toEqual([]);
  });
  it("disposes a relay whose initialization completes after cancellation", async () => {
    const f = fixture();
    const controller = new AbortController();
    let disposals = 0;
    f.dependencies.relay = async () => {
      controller.abort();
      let finish!: () => void;
      const closed = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {
        baseUrl: "http://127.0.0.1:45678",
        closed,
        dispose: () => {
          disposals++;
          finish();
        },
      };
    };
    await expect(
      openSshDaemonTransport({ alias: "work-machine", signal: controller.signal }, f.dependencies),
    ).rejects.toThrow();
    expect(disposals).toBe(1);
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
  });
  it.skipIf(spawnSync("ssh", ["-V"], { timeout: 2_000 }).status !== 0)(
    "keeps tunnel ownership under real OpenSSH Host defaults while preserving discovery reuse and trust",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "tmux-ide-ssh-config-"));
      const config = join(directory, "config");
      const f = fixture();
      let connection: Awaited<ReturnType<typeof openSshDaemonTransport>> | undefined;
      try {
        writeFileSync(
          config,
          [
            "Host work-machine",
            "  HostName target.invalid",
            "  User configured-user",
            "  Port 2201",
            "  ProxyJump jump-user@jump.invalid:2202",
            "  StrictHostKeyChecking yes",
            `  UserKnownHostsFile ${directory}/known_hosts`,
            "Host *",
            "  ControlMaster auto",
            `  ControlPath ${directory}/master-%C`,
            "  ControlPersist 10m",
            "  ForkAfterAuthentication yes",
            "",
          ].join("\n"),
        );
        connection = await openSshDaemonTransport({ alias: "work-machine" }, f.dependencies);
        // -G evaluates ONLY this fixture config; it neither connects nor reads
        // the user's config. Evaluate the exact argv produced by the transport.
        const resolved = f.argv.map(
          (argv) =>
            new Map(
              execFileSync("ssh", ["-G", "-F", config, ...argv], {
                encoding: "utf8",
                timeout: 2_000,
                stdio: ["ignore", "pipe", "pipe"],
              })
                .trim()
                .split("\n")
                .map((line) => {
                  const separator = line.indexOf(" ");
                  return [line.slice(0, separator), line.slice(separator + 1)];
                }),
            ),
        );
        const [discovery, tunnel] = resolved;
        expect(discovery.get("controlmaster")).toBe("auto");
        expect(discovery.get("controlpath")).toContain(`${directory}/master-`);
        expect(discovery.get("controlpersist")).toBe("600");
        expect(tunnel.get("controlmaster")).toBe("false");
        // OpenSSH omits disabled ControlPath from -G output.
        expect(tunnel.has("controlpath")).toBe(false);
        for (const settings of resolved) {
          expect(settings.get("forkafterauthentication")).toBe("no");
          expect(settings.get("hostname")).toBe("target.invalid");
          expect(settings.get("user")).toBe("configured-user");
          expect(settings.get("port")).toBe("2201");
          expect(settings.get("proxyjump")).toBe("jump-user@jump.invalid:2202");
          expect(settings.get("stricthostkeychecking")).toBe("true");
          expect(settings.get("userknownhostsfile")).toBe(`${directory}/known_hosts`);
        }
      } finally {
        connection?.dispose();
        await connection?.closed;
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
  it("preserves remote localhost resolution for IPv6-only listeners", async () => {
    const f = fixture({ version: 1, daemon: { ...daemon, bindHostname: "localhost" } });
    const result = await openSshDaemonTransport({ alias: "host" }, f.dependencies);
    expect(f.argv[1]).toContain("127.0.0.1:43210:localhost:7331");
    result.dispose();
    await result.closed;
  });
  it("rejects readiness when SSH exits before close and a pending probe succeeds", async () => {
    const f = fixture();
    f.dependencies.probe = async () => {
      f.children[1].exitCode = 0;
      f.children[1].emit("exit", 0, null);
      return true;
    };
    await expect(openSshDaemonTransport({ alias: "host" }, f.dependencies)).rejects.toThrow(
      "tunnel could not authenticate",
    );
    // close may trail exit while inherited stdio remains open; it cannot revive readiness.
    f.children[1].emit("close", 0);
  });
  it("rejects incompatible, non-loopback, unauthenticated and unexpected descriptors", async () => {
    for (const modified of [
      { authToken: null },
      { bindHostname: "evil.example" },
      { protocolVersion: 99 },
    ]) {
      const f = fixture({ version: 1, daemon: { ...daemon, ...modified } });
      await expect(openSshDaemonTransport({ alias: "host" }, f.dependencies)).rejects.toThrow(
        "invalid or incompatible",
      );
      expect(f.children).toHaveLength(1);
    }
    // What this version answers itself stays exactly the contract.
    expect(RemoteDaemonHandshakeSchema.safeParse({ version: 1, daemon, extra: true }).success).toBe(
      false,
    );
  });
  it("reaches a later daemon, and reads its new reasons as unavailable", async () => {
    const { examples } = JSON.parse(
      readFileSync(
        new URL(
          "../../../contracts/fixtures/from-the-future/remote-daemon-info.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      examples: { adds: string; now: string; frame: { daemon?: object; error?: object } }[];
    };
    for (const { adds, now, frame } of examples) {
      expect(RemoteDaemonHandshakeSchema.safeParse(frame).success, adds).toBe(false);
      const later = {
        ...frame,
        later: 1,
        ...(frame.daemon ? { daemon: { ...frame.daemon, later: 1 } } : {}),
        ...(frame.error ? { error: { ...frame.error, later: 1 } } : {}),
      };
      const opened = openSshDaemonTransport({ alias: "host" }, fixture(later).dependencies);
      if (frame.error) {
        await expect(opened, adds).rejects.toMatchObject({ code: "unavailable" });
        continue;
      }
      const transport = await opened;
      const { provenance, ...known } = frame.daemon as Record<string, unknown>;
      expect(provenance).toBeDefined();
      expect(transport.daemon, adds).toEqual(known);
      transport.dispose();
      const today = JSON.parse(
        JSON.stringify(frame).replaceAll('"from_the_future"', JSON.stringify(now)),
      );
      expect(RemoteDaemonHandshakeSchema.safeParse(today).error, adds).toBeUndefined();
    }
  });
  it("rejects option injection before spawning", async () => {
    for (const alias of [
      "-oProxyCommand=evil",
      "host\ncommand",
      "",
      "two words",
      "user@host;evil",
      "host$(evil)",
      "x".repeat(256),
    ]) {
      const f = fixture();
      await expect(openSshDaemonTransport({ alias }, f.dependencies)).rejects.toThrow(
        "invalid SSH destination",
      );
      expect(f.children).toHaveLength(0);
    }
  });
  it("caps discovery output without revealing its contents", async () => {
    const f = fixture(daemon.authToken.repeat(3000));
    await expect(openSshDaemonTransport({ alias: "host" }, f.dependencies)).rejects.toThrow(
      "response exceeded limit",
    );
    expect(f.children).toHaveLength(1);
  });
  it("bounds discovery and kills only its owned process", async () => {
    const f = fixture();
    f.dependencies.spawn = () => {
      const child = new FakeChild();
      f.children.push(child);
      return child as unknown as SshTransportChild;
    };
    await expect(
      openSshDaemonTransport({ alias: "host", timeoutMs: 10 }, f.dependencies),
    ).rejects.toThrow("cancelled or timed out");
    expect(f.children[0].kills).toEqual(["SIGTERM"]);
  });
  it("bounds a probe that does not cooperate with cancellation", async () => {
    const f = fixture();
    f.dependencies.probe = () => new Promise(() => {});
    await expect(
      openSshDaemonTransport({ alias: "host", timeoutMs: 10 }, f.dependencies),
    ).rejects.toThrow("timeout");
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
  });
  it("continues to own cancellation after readiness and signals tunnel loss", async () => {
    const f = fixture();
    const abort = new AbortController();
    const result = await openSshDaemonTransport(
      { alias: "host", signal: abort.signal },
      f.dependencies,
    );
    abort.abort();
    await result.closed;
    expect(f.children[1].kills).toEqual(["SIGTERM"]);
  });
  it("never exposes injected dependency error content", async () => {
    const f = fixture();
    f.dependencies.spawn = () => {
      throw new Error(daemon.authToken);
    };
    await expect(openSshDaemonTransport({ alias: "host" }, f.dependencies)).rejects.toThrow(
      "could not establish transport",
    );
  });
});
describe("SSH forwarded daemon identity", () => {
  it("does not send credentials to a wrong local listener", async () => {
    const requests: RequestInit[] = [];
    const request = (async (_input: unknown, init: RequestInit) => {
      requests.push(init);
      return Response.json({
        ok: true,
        ...daemon,
        instanceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      });
    }) as typeof fetch;
    expect(
      await probeSshDaemonIdentity(
        "http://127.0.0.1:43210",
        daemon,
        new AbortController().signal,
        request,
      ),
    ).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers).toBeUndefined();
    expect(requests[0].redirect).toBe("error");
  });
  it("requires matching authenticated full identity, not only the public probe", async () => {
    const identity = {
      protocolVersion: daemon.protocolVersion,
      productVersion: daemon.productVersion,
      instanceId: daemon.instanceId,
      startedAt: daemon.startedAt,
    };
    for (const mismatch of [false, true]) {
      const requests: RequestInit[] = [];
      const request = (async (_input: unknown, init: RequestInit) => {
        requests.push(init);
        return requests.length === 1
          ? Response.json({ ok: true, ...daemon })
          : Response.json({
              status: "ok",
              daemon: { ...identity, productVersion: mismatch ? "other" : identity.productVersion },
              capabilities: { appWindowMutation: { available: false, reason: "not supported" } },
            });
      }) as typeof fetch;
      expect(
        await probeSshDaemonIdentity(
          "http://127.0.0.1:43210",
          daemon,
          new AbortController().signal,
          request,
        ),
      ).toBe(!mismatch);
      expect(requests).toHaveLength(2);
      expect(requests[1].headers).toEqual({
        Authorization: `Bearer ${daemon.authToken}`,
        "Content-Type": "application/json",
      });
    }
  });
  it("takes what a newer daemon adds, but never without the exact identity (#1245)", async () => {
    const { protocolVersion, productVersion, instanceId, startedAt } = daemon;
    const identity = { protocolVersion, productVersion, instanceId, startedAt };
    const probe = (answer: object) => {
      let calls = 0;
      return probeSshDaemonIdentity(
        "http://127.0.0.1:43210",
        daemon,
        new AbortController().signal,
        (async () =>
          Response.json(calls++ === 0 ? { ok: true, ...daemon } : answer)) as typeof fetch,
      );
    };
    const later = {
      status: "ok",
      later: 1,
      capabilities: { appWindowMutation: { available: false, reason: "no", later: 1 }, later: {} },
    };
    expect(await probe({ ...later, daemon: identity })).toBe(true);
    for (const wrong of [
      undefined,
      null,
      {},
      { ...identity, later: 1 },
      { ...identity, instanceId: undefined },
      { ...identity, instanceId: "22222222-2222-4222-8222-222222222222" },
      { ...identity, startedAt: "2020-01-01T00:00:00.000Z" },
      { ...identity, productVersion: "0.0.1" },
      { ...identity, protocolVersion: protocolVersion + 1 },
      { ...identity, environmentId: "22222222-2222-4222-8222-222222222222" },
    ])
      expect(await probe({ ...later, daemon: wrong }), JSON.stringify(wrong)).toBe(false);
    expect(await probe({ ...later, daemon: identity, status: "later" })).toBe(false);
    expect(await probe({ ...later, daemon: identity, capabilities: {} })).toBe(false);
  });
  it("caps credential-free response before any bearer request", async () => {
    let calls = 0;
    const request = (async () => {
      calls++;
      return new Response("x".repeat(32769));
    }) as unknown as typeof fetch;
    await expect(
      probeSshDaemonIdentity(
        "http://127.0.0.1:43210",
        daemon,
        new AbortController().signal,
        request,
      ),
    ).rejects.toThrow("exceeded limit");
    expect(calls).toBe(1);
  });
});

it("uses structured preflight failures without opening a tunnel", async () => {
  for (const code of ["daemon-missing", "incompatible", "unavailable"] as const) {
    const f = fixture({ version: 1, error: { code } });
    const error = await openSshDaemonTransport({ alias: "host" }, f.dependencies).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(SshConnectionError);
    expect((error as SshConnectionError).code).toBe(code);
    expect((error as SshConnectionError).retryable).toBe(code !== "incompatible");
    expect(f.children).toHaveLength(1);
  }
});
