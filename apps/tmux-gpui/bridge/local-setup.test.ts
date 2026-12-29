import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm, chmod, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  resolveLocalSetup,
  runLocalSetup,
  setupCli,
  SETUP_CLI_BELOW,
  SETUP_CLI_FROM,
  unavailablePhase,
  unfinishedPhase,
} from "./local-setup.ts";

async function fixture(version = "2.9.7") {
  const home = await realpath(await mkdtemp(join(tmpdir(), "gpui-setup-")));
  const root = join(home, ".local/share/tmux-ide");
  const release = join(root, "releases/install-abc123");
  const pkg = join(release, "npm/lib/node_modules/tmux-ide");
  const node = join(release, "node/bin/node");
  const cli = join(pkg, "bin/cli.js");
  await mkdir(join(pkg, "bin"), { recursive: true });
  await mkdir(join(release, "node/bin"), { recursive: true });
  await writeFile(node, "fake executable; never executed", { mode: 0o700 });
  await writeFile(cli, "fake CLI; never executed");
  await writeFile(
    join(pkg, "package.json"),
    JSON.stringify({ name: "tmux-ide", version, bin: { "tmux-ide": "bin/cli.js" } }),
  );
  await writeFile(join(root, "installer-v1"), "1\n");
  await writeFile(join(release, ".installer-release-v1"), "1\n");
  await symlink(release, join(root, "current"));
  return {
    home,
    root,
    release,
    pkg,
    node,
    cli,
    close: () => rm(home, { recursive: true, force: true }),
  };
}
const ready = (version: string) =>
  JSON.stringify({
    ok: true,
    status: "ready",
    productVersion: version,
    instanceId: "private-fixture-owner",
  });

test("fixed managed lookup and explicit supported update use pinned paths and bounded runner", async () => {
  for (const version of [
    "2.9.6",
    "2.9.12",
    "2.9.13",
    "2.9.21",
    "2.9.100",
    "2.9.987654321",
    "2.9.18446744073709551615",
    "2.10.0",
    "2.99.3",
  ]) {
    const f = await fixture(version);
    try {
      const result = await resolveLocalSetup({ home: f.home });
      assert.equal(result.kind, "available");
      if (result.kind !== "available") throw new Error("Unavailable fixture");
      const calls: string[][] = [];
      assert.deepEqual(
        await runLocalSetup(result.installation, {
          run: async (executable, args, options) => {
            assert.equal(executable, f.node);
            assert.equal(options.cwd, f.home);
            assert.equal(options.timeout, 15000);
            assert.equal(options.maxBuffer, 4096);
            calls.push([...args]);
            return args[1] === "--version" ? `tmux-ide v${version}\n` : ready(version);
          },
        }),
        { kind: "ready" },
      );
      assert.deepEqual(calls, [
        [f.cli, "--version"],
        [f.cli, "update", "--daemon", "--json"],
      ]);
    } finally {
      await f.close();
    }
  }
});

test("unsupported versions never execute, including newer installs and prereleases", async () => {
  for (const version of [
    "2.9.5",
    "2.8.40",
    "3.0.0",
    "2.10.0-beta.1",
    "2.9.21.1",
    "2.9.+21",
    "2.9.07",
    "02.9.6",
    "2.9",
    "v2.9.21",
    "2.9.18446744073709551616",
    "2.9.8-beta.1",
    "2.9.9-beta.1",
    "2.9.10-beta.1",
    "2.9.11-beta.1",
  ]) {
    const f = await fixture(version);
    try {
      assert.deepEqual(await resolveLocalSetup({ home: f.home }), { kind: "unsupported-version" });
    } finally {
      await f.close();
    }
  }
});

test("missing, redirected and invalid managed installations fail closed", async () => {
  const mutations = [
    async (f: Awaited<ReturnType<typeof fixture>>) => rm(join(f.root, "installer-v1")),
    async (f: Awaited<ReturnType<typeof fixture>>) =>
      writeFile(join(f.release, ".installer-release-v1"), "wrong"),
    async (f: Awaited<ReturnType<typeof fixture>>) => chmod(f.node, 0o600),
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await rm(f.cli);
      await symlink(f.node, f.cli);
    },
    async (f: Awaited<ReturnType<typeof fixture>>) =>
      writeFile(join(f.pkg, "package.json"), JSON.stringify({ name: "other", version: "2.9.7" })),
    async (f: Awaited<ReturnType<typeof fixture>>) => {
      await rm(join(f.root, "current"));
      await symlink(f.home, join(f.root, "current"));
    },
  ];
  for (const mutate of mutations) {
    const f = await fixture();
    try {
      await mutate(f);
      assert.deepEqual(await resolveLocalSetup({ home: f.home }), { kind: "invalid" });
    } finally {
      await f.close();
    }
  }
  const f = await fixture();
  try {
    await rm(f.root, { recursive: true });
    assert.deepEqual(await resolveLocalSetup({ home: f.home }), { kind: "missing" });
  } finally {
    await f.close();
  }
});

test("revalidation prevents replaced or forged installation execution", async () => {
  const f = await fixture();
  try {
    const result = await resolveLocalSetup({ home: f.home });
    if (result.kind !== "available") throw new Error("Unavailable fixture");
    const run = async () => {
      throw new Error("must not execute");
    };
    assert.deepEqual(await runLocalSetup({ ...result.installation }, { run }), {
      kind: "installation-changed",
    });
    await writeFile(f.cli, "replacement");
    assert.deepEqual(await runLocalSetup(result.installation, { run }), {
      kind: "installation-changed",
    });
    const fresh = await resolveLocalSetup({ home: f.home });
    if (fresh.kind !== "available") throw new Error("Unavailable fixture");
    let calls = 0;
    assert.deepEqual(
      await runLocalSetup(fresh.installation, {
        run: async () => {
          calls++;
          await writeFile(f.cli, "second replacement");
          return "tmux-ide v2.9.7";
        },
      }),
      { kind: "installation-changed" },
    );
    assert.equal(calls, 1);
  } finally {
    await f.close();
  }
});

test("only bounded exact successful receipts count; errors expose no private diagnostics", async () => {
  const f = await fixture();
  try {
    const result = await resolveLocalSetup({ home: f.home });
    if (result.kind !== "available") throw new Error("Unavailable fixture");
    for (const output of [
      "not json",
      "{}",
      ready("2.9.6"),
      "x".repeat(4097),
      ready("2.9.7").replace("ready", "kept-newer"),
      ready("2.9.7").replace("true", "false"),
      ready("2.9.7").replace("instanceId", "instance"),
    ]) {
      assert.deepEqual(
        await runLocalSetup(result.installation, {
          run: async (_exe, args) => (args[1] === "--version" ? "tmux-ide v2.9.7" : output),
        }),
        { kind: "invalid-response" },
      );
    }
    const more = JSON.stringify({ ...JSON.parse(ready("2.9.7")), later: "private" });
    assert.deepEqual(
      await runLocalSetup(result.installation, {
        run: async (_exe, args) => (args[1] === "--version" ? "tmux-ide v2.9.7" : more),
      }),
      { kind: "ready" },
    );
    assert.deepEqual(
      await runLocalSetup(result.installation, {
        run: async () => {
          throw new Error("private stderr/token");
        },
      }),
      { kind: "failed" },
    );
    let calls = 0;
    assert.deepEqual(
      await runLocalSetup(result.installation, {
        run: async () => {
          calls++;
          return "tmux-ide v2.9.8";
        },
      }),
      { kind: "invalid-response" },
    );
    assert.equal(calls, 1);
  } finally {
    await f.close();
  }
});

test("abort before spawn and after setup begins means stopped waiting, never rollback", async () => {
  const f = await fixture();
  try {
    const result = await resolveLocalSetup({ home: f.home });
    if (result.kind !== "available") throw new Error("Unavailable fixture");
    const early = new AbortController();
    early.abort();
    assert.deepEqual(
      await runLocalSetup(result.installation, {
        signal: early.signal,
        run: async () => {
          throw new Error("must not execute");
        },
      }),
      { kind: "stopped-waiting" },
    );
    const controller = new AbortController();
    let calls = 0;
    assert.deepEqual(
      await runLocalSetup(result.installation, {
        signal: controller.signal,
        run: async (_exe, args) => {
          calls++;
          if (args[1] === "--version") return "tmux-ide v2.9.7";
          controller.abort();
          return ready("2.9.7");
        },
      }),
      { kind: "stopped-waiting" },
    );
    assert.equal(calls, 2);
  } finally {
    await f.close();
  }
});

for (const version of ["2.9.8", "2.9.9", "2.9.10", "2.9.11", "2.9.12"]) {
  test(`qualified ${version} still rejects mismatched executable and daemon identities`, async () => {
    const f = await fixture(version);
    const previous = `2.9.${Number(version.split(".")[2]) - 1}`;
    try {
      const result = await resolveLocalSetup({ home: f.home });
      assert.equal(result.kind, "available");
      if (result.kind !== "available") throw new Error("Unavailable fixture");
      for (const mismatch of ["executable", "daemon"]) {
        const calls: string[][] = [];
        assert.deepEqual(
          await runLocalSetup(result.installation, {
            run: async (_executable, args) => {
              calls.push([...args]);
              return args[1] === "--version"
                ? `tmux-ide v${mismatch === "executable" ? previous : version}`
                : ready(previous);
            },
          }),
          { kind: "invalid-response" },
        );
        assert.equal(calls.length, mismatch === "executable" ? 1 : 2);
      }
    } finally {
      await f.close();
    }
  });
}

const root = new URL("../../../", import.meta.url);

test("the bridge and the native app accept the same CLI versions", () => {
  const rust = readFileSync(
    new URL("apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_daemon/local_setup.rs", root),
    "utf8",
  );
  const bounds =
    /const SETUP_CLI: std::ops::Range<\(u64, u64, u64\)> = \((\d+), (\d+), (\d+)\)\.\.\((\d+), (\d+), (\d+)\);/u.exec(
      rust,
    );
  assert.ok(bounds, "SETUP_CLI not found in local_setup.rs");
  assert.deepEqual([...SETUP_CLI_FROM], bounds.slice(1, 4).map(BigInt));
  assert.deepEqual([...SETUP_CLI_BELOW], bounds.slice(4, 7).map(BigInt));
});

test("the CLI version this repository releases can be set up by the bridge", () => {
  const { name, version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.equal(name, "tmux-ide");
  assert.ok(setupCli(version), `CLI ${version} is outside SETUP_CLI_FROM..SETUP_CLI_BELOW`);
});

test("a tool that refuses the arguments is told from one that fails", async () => {
  for (const [code, kind] of [
    [2, "invalid-response"],
    [1, "failed"],
  ] as const) {
    const f = await fixture();
    try {
      await writeFile(f.node, `#!/bin/sh\nexit ${code}\n`);
      const result = await resolveLocalSetup({ home: f.home });
      if (result.kind !== "available") throw new Error("Unavailable fixture");
      assert.deepEqual(await runLocalSetup(result.installation), { kind });
    } finally {
      await f.close();
    }
  }
});

test("an answer the app doesn't know means that the tool doesn't match", () => {
  assert.equal(unfinishedPhase("invalid-response"), "unsupported");
  assert.equal(unfinishedPhase("stopped-waiting"), "stopped-waiting");
  assert.equal(unfinishedPhase("failed"), "failed");
  assert.equal(unfinishedPhase("installation-changed"), "failed");
});

test("a broken installation is unrecognized, not an unsupported version", () => {
  assert.equal(unavailablePhase("missing"), "missing");
  assert.equal(unavailablePhase("invalid"), "unrecognized");
  assert.equal(unavailablePhase("unsupported-version"), "unsupported");
});
