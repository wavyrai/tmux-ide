// Live: split a pane into the viewed session from outside the app, against an
// owned scratch tmux server and daemon (never the developer's). SMOKE_CLI runs
// another daemon build, e.g. an installed 2.9.15 bin/cli.js.
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createScratchFleet } from "../../../../scripts/lib/product-fixtures/scratch-fleet.ts";
import { startDaemon } from "../../../../scripts/lib/product-fixtures/daemon.ts";
import { stopFixtureChild } from "../fixture-child.mjs";
const { AbortSignal } = globalThis;

const [guiTestBinary] = process.argv.slice(2);
assert(
  guiTestBinary && isAbsolute(guiTestBinary),
  "Usage: node --import tsx native-topology-split-smoke.mjs ABS_GUI_TEST_BINARY",
);
// SMOKE_AWAY_MS: move the window on screen to another session, and back that
// long after, instead of splitting (card #1155). A move puts the window in both
// sessions only for a moment, which the daemon does not always see. With
// SMOKE_LINK=1 the window stays in both for that time, which it always sees.
// SMOKE_LINK_MS: link the window on screen into another session for that long
// while the app types into it (card #1173); SMOKE_LINK_QUIET=1 types nothing.
const linkFor = process.env.SMOKE_LINK_MS ? Number(process.env.SMOKE_LINK_MS) : null;
const away = process.env.SMOKE_AWAY_MS ? Number(process.env.SMOKE_AWAY_MS) : null;
const fleet = await createScratchFleet({
  sessions: away === null && linkFor === null ? 1 : 2,
  windowsPerSession: away === null ? 1 : 2,
  slug: "topology",
});
const signals = join(fleet.root, "signals");
mkdirSync(signals, { recursive: true });
const tmux = (...args) =>
  execFileSync(fleet.environment.TMUX_IDE_TMUX_BIN, ["-S", fleet.socketPath, ...args], {
    env: { ...process.env, ...fleet.environment },
    timeout: 5000,
  });
/** Another client moves the window of `pane` (the app's id for it), which counts, to `to`. */
async function moveAwayAndBack(pane, from, to) {
  const [window, index] = tmux(
    "list-panes",
    "-s",
    "-t",
    `=${from}:`,
    "-F",
    "#{window_id} #{window_index} #{@tmux_ide_pane_id}",
  )
    .toString()
    .split("\n")
    .map((line) => line.split(" "))
    .find((fields) => fields[2] === pane);
  tmux("select-window", "-t", `=${from}:${index}`);
  const count = "n=0; while :; do n=$((n+1)); echo tick-$n; sleep 0.2; done &";
  tmux("send-keys", "-t", window, "-l", count);
  tmux("send-keys", "-t", window, "Enter");
  await delay(1500);
  if (process.env.SMOKE_LINK) {
    tmux("link-window", "-d", "-s", window, "-t", `=${to}:9`);
    await delay(away);
    tmux("unlink-window", "-t", `=${to}:9`);
  } else {
    tmux("move-window", "-d", "-s", window, "-t", `=${to}:9`);
    await delay(away);
    tmux("move-window", "-s", window, "-t", `=${from}:${index}`);
  }
  writeFileSync(join(signals, "move-done"), String(Date.now()));
}
/** Another client links the window of `pane` into `to`, and unlinks it later. */
async function linkForAWhile(pane, from, to) {
  const window = tmux(
    "list-panes",
    "-s",
    "-t",
    `=${from}:`,
    "-F",
    "#{window_id} #{@tmux_ide_pane_id}",
  )
    .toString()
    .split("\n")
    .map((line) => line.split(" "))
    .find((fields) => fields[1] === pane)[0];
  tmux("link-window", "-d", "-s", window, "-t", `=${to}:9`);
  writeFileSync(join(signals, "link-done"), String(Date.now()));
  await delay(linkFor);
  tmux("unlink-window", "-t", `=${to}:9`);
  writeFileSync(join(signals, "unlink-done"), String(Date.now()));
}
let daemon, child;
try {
  daemon = await startDaemon(
    fleet,
    process.env.SMOKE_CLI ? { cliPath: process.env.SMOKE_CLI } : {},
  );
  child = spawn(
    guiTestBinary,
    [
      "--ignored",
      "--nocapture",
      "--test-threads=1",
      process.env.SMOKE_TEST ??
        (linkFor !== null
          ? "typing_as_the_window_is_linked_elsewhere_stays_in_the_terminal"
          : away === null
            ? "a_pane_split_in_or_closed_from_outside_keeps_the_open_stream"
            : "a_window_moved_to_another_session_and_back_takes_input_again"),
    ],
    {
      env: {
        ...process.env,
        ...fleet.environment,
        TMUX_IDE_TEST_DAEMON_RECORD: join(fleet.daemonInfoDir, "daemon.json"),
        TMUX_IDE_TEST_SIGNAL_DIR: signals,
        // Longer than the app waits for a shared window: 30 s from the first
        // refusal, which comes after about 11 s when nothing is typed.
        ...(linkFor > (process.env.SMOKE_LINK_QUIET ? 46000 : 36000)
          ? { TMUX_IDE_TEST_LINK_STAYS: "1" }
          : {}),
        ...(process.env.SMOKE_LINK_QUIET ? { TMUX_IDE_TEST_LINK_QUIET: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let split = false;
  let closed = false;
  let moving = null;
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-262144);
      if (process.env.SMOKE_TRANSCRIPT) appendFileSync(process.env.SMOKE_TRANSCRIPT, chunk);
      if (!split && output.includes("TOPOLOGY_SPLIT_READY")) {
        split = true;
        // Another tmux client splits the viewed session, as `tmux-ide open` does.
        const pane = fleet.initialPanes.find((p) => p.sessionName === fleet.sessionNames[0]).paneId;
        tmux("split-window", "-h", "-t", pane, "-d");
        writeFileSync(join(signals, "split-done"), String(Date.now()));
      }
      if (output.includes("TOPOLOGY_REPLACE_READY") && !closed) {
        closed = true;
        // Another client splits a new pane in, then kills the selected one.
        const pane = fleet.initialPanes.find((p) => p.sessionName === fleet.sessionNames[0]).paneId;
        tmux("split-window", "-d", "-t", pane, "sh -i");
        tmux("kill-pane", "-t", pane);
        writeFileSync(join(signals, "replace-done"), String(Date.now()));
      }
      const move = /^TOPOLOGY_MOVE_READY (.+)\n/m.exec(output);
      if (move && !moving) moving = moveAwayAndBack(...JSON.parse(move[1]));
      const link = /^TOPOLOGY_LINK_READY (.+)\n/m.exec(output);
      if (link && !moving) moving = linkForAWhile(...JSON.parse(link[1]));
      if (!closed && output.includes("TOPOLOGY_CLOSE_READY")) {
        closed = true;
        // Another tmux client closes the pane it split in.
        const session = fleet.sessionNames[0];
        const first = fleet.initialPanes.find((p) => p.sessionName === session).paneId;
        const added = tmux("list-panes", "-s", "-t", session, "-F", "#{pane_id}")
          .toString()
          .trim()
          .split("\n")
          .find((pane) => pane !== first);
        if (added) tmux("kill-pane", "-t", added);
        writeFileSync(join(signals, "close-done"), String(Date.now()));
      }
    });
  const [code, signal] = await once(child, "close", { signal: AbortSignal.timeout(180000) });
  const line = output.split("\n").find((l) => l.startsWith("TOPOLOGY_LIVE "));
  console.log(line ? JSON.stringify(JSON.parse(line.slice(14)), null, 1) : output.slice(-4000));
  await moving;
  if (linkFor !== null) {
    // The keys typed into the shared window reached no other pane.
    const own = JSON.parse(/^TOPOLOGY_LINK_READY (.+)$/m.exec(output)[1])[0];
    const got = tmux("list-panes", "-a", "-F", "#{pane_id} #{@tmux_ide_pane_id}")
      .toString()
      .trim()
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([pane]) =>
        /meant-for|keys-/.test(tmux("capture-pane", "-p", "-S", "-", "-t", pane).toString()),
      )
      .map(([, id]) => (id === own ? "its own pane" : id));
    console.log(JSON.stringify({ gotTheKeys: got }));
    assert.deepEqual(
      got.filter((pane) => pane !== "its own pane"),
      [],
    );
  }
  assert.equal(signal, null);
  assert.equal(code, 0, output.replaceAll(daemon.record.authToken, "[redacted]"));
} finally {
  try {
    await stopFixtureChild(child);
  } finally {
    try {
      await daemon?.stop();
    } finally {
      await fleet.dispose();
    }
  }
}
