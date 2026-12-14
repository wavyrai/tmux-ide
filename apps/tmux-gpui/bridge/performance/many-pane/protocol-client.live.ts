/**
 * Live check for protocol-client.ts (card #974), on a scratch tmux server and
 * a scratch daemon; nothing else is touched.
 *
 *   node --import tsx apps/tmux-gpui/bridge/performance/many-pane/protocol-client.live.ts
 *
 * One session with four panes: three in its front window (a shell, `cat`, a
 * shell) and one in its back window. The client opens, every pane seeds over
 * semantic-binary-v1, the back pane is told hidden, an echo in the `cat` pane
 * comes back, close() then open() works again, and everything is torn down.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createScratchFleet } from "../../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import { startDaemon } from "../../../../../scripts/lib/product-fixtures/daemon.ts";
import type { FleetPane, SessionAddress } from "./contract.ts";
import { createManyPaneClient, type VisibilityRecord } from "./protocol-client.ts";

for (const key of Object.keys(process.env))
  if (key === "TMUX" || key.startsWith("TMUX_") || key === "NODE_OPTIONS" || key === "NODE_PATH")
    delete process.env[key];

const log = (line: string, value?: unknown): void =>
  console.log(value === undefined ? line : `${line} ${JSON.stringify(value)}`);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const fleet = await createScratchFleet({ sessions: 1, windowsPerSession: 2, slug: "mp974" });
const tmuxBin = execFileSync("which", ["tmux"], { encoding: "utf8" }).trim();
const tmux = (...args: string[]): string =>
  execFileSync(tmuxBin, ["-S", fleet.socketPath, ...args], {
    encoding: "utf8",
    timeout: 5_000,
    env: { ...process.env, TMUX: "" },
  }).trim();
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let client: ReturnType<typeof createManyPaneClient> | undefined;
let daemonPid = 0;
let failure: unknown;
try {
  const session = fleet.sessionNames[0]!;
  const catRuntime = tmux(
    "split-window",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    "-t",
    `=${session}:=one`,
    "exec cat",
  );
  tmux("split-window", "-d", "-t", `=${session}:=one`, "exec sh -i");
  const runtimePanes = tmux(
    "list-panes",
    "-s",
    "-t",
    `=${session}`,
    "-F",
    "#{pane_id} #{window_name}",
  )
    .split("\n")
    .map((line) => line.split(" ") as [string, string]);
  assert.equal(runtimePanes.length, 4, "four panes");
  log("tmux panes", runtimePanes);

  daemon = await startDaemon(fleet);
  daemonPid = daemon.record.pid;
  const workspaceName = await daemon.promote(session);
  const owner = { Authorization: `Bearer ${daemon.record.authToken}` };
  const servers = (await (
    await fetch(`${daemon.baseUrl}/api/v1/tmux-servers`, { headers: owner })
  ).json()) as { servers: { serverId: string; generation: string }[] };
  assert.equal(servers.servers.length, 1, "one scratch tmux server");
  const server = servers.servers[0]!;
  const sessions = (await (
    await fetch(
      `${daemon.baseUrl}/api/v1/tmux-servers/${server.serverId}/${server.generation}/sessions?version=3`,
      { headers: owner },
    )
  ).json()) as { sessions: { sessionName: string; liveSessionId: string }[] };
  const liveSessionId = sessions.sessions.find((row) => row.sessionName === session)?.liveSessionId;
  assert(liveSessionId, "live session id");

  const semantic = async (runtimePane: string): Promise<string> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = tmux("show-options", "-p", "-v", "-t", runtimePane, "@tmux_ide_pane_id");
      if (id) return id;
      await sleep(100);
    }
    throw new Error(`no semantic id for ${runtimePane}`);
  };
  const panes: FleetPane[] = [];
  for (const [runtimePane, window] of runtimePanes)
    panes.push({
      pane: await semantic(runtimePane),
      runtimePane,
      window: window === "one" ? "front" : "back",
      role: runtimePane === catRuntime ? "target" : "idle",
    });
  log("fleet panes", panes);
  const target = panes.find((pane) => pane.role === "target")!.pane;
  const back = panes.filter((pane) => pane.window === "back").map((pane) => pane.pane);

  const address: SessionAddress = {
    baseUrl: daemon.baseUrl,
    ownerToken: daemon.record.authToken,
    daemonInstanceId: daemon.record.instanceId,
    daemonRecordPath: join(fleet.daemonInfoDir, "daemon.json"),
    serverId: server.serverId,
    generation: server.generation,
    liveSessionId,
    workspaceName,
    panes,
  };
  client = createManyPaneClient({ address, selectedPane: target, openTimeoutMs: 15_000 });

  for (const round of [1, 2]) {
    const opened = await client.open();
    log(`open ${round} ms`, Math.round(opened.allSeededAtMs - opened.startedAtMs));
    log(`open ${round} spent`, opened.spent);
    const diagnostics = client.diagnostics();
    log(`open ${round} offered`, diagnostics.offeredVersions);
    log(`open ${round} encodings`, diagnostics.negotiatedEncodings);
    log(`open ${round} redeemInUpgrade`, diagnostics.redeemInUpgrade);
    log(`open ${round} selection`, diagnostics.selection);
    const counters = client.counters();
    for (const pane of panes) {
      assert.equal(counters.panes[pane.pane]?.seeds, round, `${pane.pane} seeded in open ${round}`);
      assert.equal(diagnostics.negotiatedEncodings[pane.pane], "semantic-binary-v1");
    }
    assert.equal(diagnostics.redeemInUpgrade, true, "redeem carried by the upgrade");
    assert.equal(opened.spent.httpRequests, 2, "capabilities + attach");
    assert.equal(opened.spent.wsUpgrades, 1);
    // The back window's pane is hidden after its first commit.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const told = client.diagnostics().visibility.filter((entry) => back.includes(entry.pane));
      if (told.length >= round) break;
      await sleep(50);
    }
    const told: readonly VisibilityRecord[] = client.diagnostics().visibility;
    log(
      `open ${round} visibility`,
      told.map(({ pane, visibility }) => ({ pane, visibility })),
    );
    assert.deepEqual(
      told.filter((entry) => entry.visibility === "hidden").map((entry) => entry.pane),
      Array.from({ length: round }, () => back).flat(),
      "only the back pane is hidden, once per open",
    );
    const marker = `MP974ECHO${round}X${process.pid}`;
    const sample = await client.echo(target, marker, 5_000);
    log(`echo ${round}`, sample);
    assert.equal(sample.ok, true, "echo in the cat pane");
    if (sample.ok) log(`echo ${round} latency ms`, Math.round(sample.echoAtMs - sample.sentAtMs));
    await client.close();
    log(`close ${round}`, client.counters().closes.at(-1));
    assert.equal(client.counters().closes.length, round);
  }
  log("counters", client.counters());
  log("faults", client.diagnostics().faults);
  assert.deepEqual(client.diagnostics().faults, [], "no faults");
} catch (error) {
  failure = error;
} finally {
  await client?.close().catch(() => undefined);
  await daemon?.stop();
  await fleet.dispose();
}
let serverGone = false;
try {
  execFileSync(tmuxBin, ["-S", fleet.socketPath, "list-sessions"], { stdio: "ignore" });
} catch {
  serverGone = true;
}
let daemonGone = daemonPid > 0;
try {
  if (daemonPid > 0) process.kill(daemonPid, 0);
  daemonGone = false;
} catch {
  /* Gone. */
}
log("cleanup", { tmuxServerGone: serverGone, daemonGone, daemonPid });
if (failure) {
  console.error(failure);
  process.exit(1);
}
assert(serverGone && daemonGone, "cleanup");
log("PASS");
