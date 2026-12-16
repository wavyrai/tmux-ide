/* global process, structuredClone */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { comparablesOf, compareReports, REPORT_SCHEMA } from "./stats.mjs";

const report = (comparable, extra = {}) => ({
  schema: REPORT_SCHEMA,
  completed: true,
  quick: false,
  comparable,
  ...extra,
});
const metric = (id, kind, value) => ({ id, kind, value });

test("equal runs pass every metric", () => {
  const runs = [metric("N4/echo.median", "latency", 3), metric("N4/survived", "flag", true)];
  const result = compareReports(report(runs), report(runs));
  assert.equal(result.failures, 0);
  assert.equal(result.rows.length, 2);
});

test("a metric in one run only fails", () => {
  const result = compareReports(
    report([metric("N4/echo.median", "latency", 3), metric("N4/extra", "count", 1)]),
    report([metric("N4/echo.median", "latency", 3)]),
  );
  assert.equal(result.failures, 1);
  const row = result.rows.find((entry) => entry.id === "N4/extra");
  assert.equal(row.pass, false);
  assert.equal(row.reason, "only in run A");
  const reverse = compareReports(
    report([metric("N4/echo.median", "latency", 3)]),
    report([metric("N4/echo.median", "latency", 3), metric("N4/extra", "count", 1)]),
  );
  assert.equal(reverse.rows.find((entry) => entry.id === "N4/extra").reason, "only in run B");
});

test("null against null fails, for every kind", () => {
  for (const kind of ["latency", "latency-tail", "cpu", "bytes", "count", "flag"]) {
    const runs = [metric("N4/x", kind, null)];
    const result = compareReports(report(runs), report(runs));
    assert.equal(result.failures, 1, kind);
    assert.equal(result.rows[0].reason, "missing value", kind);
  }
});

test("different kinds for one id fail", () => {
  const result = compareReports(
    report([metric("N4/x", "latency", 3)]),
    report([metric("N4/x", "latency-tail", 3)]),
  );
  assert.equal(result.failures, 1);
  assert.equal(result.rows[0].reason, "kinds differ");
});

test("an incomplete, fatal, empty or foreign report is refused", () => {
  const good = report([metric("N4/x", "latency", 3)]);
  assert.throws(
    () => compareReports(report([], { completed: false, fatal: "boom" }), good),
    /run A did not complete \(boom\)/,
  );
  assert.throws(() => compareReports(good, report([])), /run B has no comparable metrics/);
  assert.throws(
    () => compareReports(good, { ...good, schema: "other" }),
    /run B is not a many-pane benchmark report/,
  );
  assert.throws(() => compareReports(good, { ...good, completed: undefined }), /did not complete/);
});

test("compare.mjs exits 0 on agreement, 1 on a FAIL, 2 on a refused report", () => {
  const dir = mkdtempSync(join(tmpdir(), "many-pane-compare-"));
  try {
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const a = write("a.json", report([metric("N4/x", "latency", 3)]));
    const b = write("b.json", report([metric("N4/x", "latency", 30)]));
    const fatal = write("fatal.json", report([], { completed: false, fatal: "boom" }));
    const run = (...paths) =>
      spawnSync(process.execPath, [join(import.meta.dirname, "compare.mjs"), ...paths], {
        encoding: "utf8",
      });
    assert.equal(run(a, a).status, 0);
    const failed = run(a, b);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /0 PASS, 1 FAIL/);
    const refused = run(fatal, fatal);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /did not complete/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("comparablesOf turns a missing path or NaN into null, which fails", () => {
  const run = {
    panes: 4,
    protocol: { open: { openMs: { summary: { median: Number.NaN } } } },
  };
  const metrics = comparablesOf([run]);
  const open = metrics.find((entry) => entry.id === "N4/open/openMs.median");
  assert.equal(open.value, null);
  assert.equal(metrics.find((entry) => entry.id === "N4/steadyChatty/echo.failures").value, null);
  assert.equal(
    metrics.some((entry) => entry.id.startsWith("N4/probe/")),
    false,
  );
  const result = compareReports(report(metrics), report(metrics));
  assert.equal(result.failures, metrics.length);
});

test("flood metrics appear only for a run that has the flood phase", () => {
  const plain = { panes: 4, protocol: {} };
  assert.equal(
    comparablesOf([plain]).some((entry) => entry.id.includes("layoutFlood")),
    false,
  );
  const flooded = {
    panes: 4,
    protocol: {
      layoutFlood: {
        closes: { count: 0 },
        survived: { value: true },
        otherPanesReseeded: { count: 0 },
        floodPaneReseeds: { count: 2 },
        quietPane: { gaps: 0, matchesTmux: true },
      },
    },
  };
  const ids = comparablesOf([flooded])
    .filter((entry) => entry.id.includes("layoutFlood"))
    .map((entry) => [entry.id, entry.value]);
  assert.deepEqual(ids, [
    ["N4/layoutFlood/closes", 0],
    ["N4/layoutFlood/survived", true],
    ["N4/layoutFlood/otherPanesReseeded", 0],
    ["N4/layoutFlood/floodPaneReseeds", 2],
    ["N4/layoutFlood/quietPaneGaps", 0],
    ["N4/layoutFlood/quietPaneMatchesTmux", true],
  ]);
});

test("a pair whose quick differs is refused, and one whose route differs", () => {
  const runs = [metric("N4/x", "latency", 3)];
  const full = report(runs, { quick: false });
  assert.throws(
    () => compareReports(full, report(runs, { quick: true })),
    /one run is --quick and one is not/,
  );
  assert.throws(
    () => compareReports(report(runs, { route: "local" }), report(runs, { route: "ssh" })),
    /routes differ \(A local, B ssh\)/,
  );
  // A report from before #984 has no route: it was a local run.
  assert.equal(compareReports(report(runs), report(runs, { route: "local" })).failures, 0);
  assert.throws(
    () => compareReports(report(runs), report(runs, { route: "ssh" })),
    /routes differ/,
  );
});

test("compare.mjs prints both heads and quick flags, and exits 2 on a quick or route mismatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "many-pane-compare-"));
  try {
    const write = (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const runs = [metric("N4/x", "latency", 3)];
    const head = (sha) => ({ machine: { gitHead: sha } });
    const a = write("a.json", report(runs, { quick: false, ...head("aaa111") }));
    const quick = write("quick.json", report(runs, { quick: true, ...head("bbb222") }));
    const ssh = write("ssh.json", report(runs, { quick: false, route: "ssh", ...head("ccc333") }));
    const run = (...paths) =>
      spawnSync(process.execPath, [join(import.meta.dirname, "compare.mjs"), ...paths], {
        encoding: "utf8",
      });
    const same = run(a, a);
    assert.equal(same.status, 0);
    assert.match(same.stdout, /^A: .*a\.json \(aaa111, quick=false, route=local\)$/mu);
    const mixed = run(a, quick);
    assert.equal(mixed.status, 2);
    assert.match(mixed.stdout, /^B: .*quick\.json \(bbb222, quick=true, route=local\)$/mu);
    assert.match(mixed.stdout, /warning: one run is --quick and one is not/);
    assert.match(mixed.stderr, /one run is --quick and one is not/);
    const routes = run(a, ssh);
    assert.equal(routes.status, 2);
    assert.match(routes.stdout, /^B: .*ssh\.json \(ccc333, quick=false, route=ssh\)$/mu);
    assert.match(routes.stderr, /routes differ \(A local, B ssh\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSH-route runs add the transport's CPU to the compared metrics; local runs do not", () => {
  const cpu = (total) => ({ total });
  const steady = {
    cpu: { sshd: cpu(3), sshTunnel: cpu(4) },
  };
  const run = (route) => ({
    panes: 4,
    route,
    protocol: { steadyChatty: steady, steadyQuiet: steady },
    probe: {
      chatty: { cpu: { sshd: cpu(5), probeDescendants: cpu(6) } },
      quiet: { cpu: { sshd: cpu(1), probeDescendants: cpu(2) } },
    },
  });
  const transport = (metrics) =>
    metrics
      .filter((entry) => /cpu\.(sshd|sshTunnel|probeDescendants)$/u.test(entry.id))
      .map((entry) => [entry.id, entry.value]);
  assert.deepEqual(transport(comparablesOf([run("ssh")])), [
    ["N4/steadyChatty/cpu.sshd", 3],
    ["N4/steadyChatty/cpu.sshTunnel", 4],
    ["N4/steadyQuiet/cpu.sshd", 3],
    ["N4/steadyQuiet/cpu.sshTunnel", 4],
    ["N4/probe/chatty/cpu.sshd", 5],
    ["N4/probe/chatty/cpu.probeDescendants", 6],
    ["N4/probe/quiet/cpu.sshd", 1],
    ["N4/probe/quiet/cpu.probeDescendants", 2],
  ]);
  assert.deepEqual(transport(comparablesOf([run("local")])), []);
  assert.deepEqual(transport(comparablesOf([run(undefined)])), []);
});

test("a report without a boolean quick is refused, not read as a full run", () => {
  const runs = [metric("N4/x", "latency", 3)];
  const full = report(runs, { quick: false });
  const unsaid = report(runs);
  delete unsaid.quick;
  assert.throws(() => compareReports(unsaid, full), /run A does not say whether it was --quick/);
  assert.throws(() => compareReports(full, unsaid), /run B does not say whether it was --quick/);
  assert.throws(
    () => compareReports(full, report(runs, { quick: 0 })),
    /run B does not say whether it was --quick/,
  );
});

const recoveryOf = (seeds) => ({
  currentMs: { summary: { median: 12, p95: 20 } },
  httpRequests: { summary: { median: 0 } },
  wsUpgrades: { summary: { median: 0 } },
  bytesIn: { summary: { median: 5000 } },
  seeds: { summary: { median: seeds } },
  patches: { summary: { median: 3 } },
  resumed: { summary: { median: 4 } },
});

test("a --many-pane run compares Home → back per dwell and each reconnect phase (#978)", () => {
  const parked = {
    panes: 4,
    protocol: {
      homeBack: { dwells: { "1s": recoveryOf(0), "15s": recoveryOf(2) } },
      reconnectQuiet: recoveryOf(0),
      reconnectChatty: recoveryOf(0),
    },
  };
  const metrics = comparablesOf([parked]);
  const ids = metrics.map((entry) => entry.id);
  assert.equal(
    ids.some((id) => /^N4\/homeBack\/(cycleMs|httpRequests|bytesIn)/u.test(id)),
    false,
  );
  for (const prefix of [
    "N4/homeBack/dwell1s",
    "N4/homeBack/dwell15s",
    "N4/reconnectQuiet",
    "N4/reconnectChatty",
  ])
    for (const [name, kind] of [
      ["currentMs.median", "latency"],
      ["currentMs.p95", "latency-tail"],
      ["httpRequests.median", "requests"],
      ["wsUpgrades.median", "upgrades"],
      ["bytesIn.median", "bytes"],
      ["seeds.median", "seeds"],
      ["patches.median", "count"],
    ])
      assert.equal(
        metrics.find((entry) => entry.id === `${prefix}/${name}`)?.kind,
        kind,
        `${prefix}/${name}`,
      );
  assert.equal(metrics.find((entry) => entry.id === "N4/homeBack/dwell15s/seeds.median").value, 2);
  assert.equal(metrics.find((entry) => entry.id === "N4/reconnectQuiet/resumed.median").value, 4);
  // One more seed after a dwell is a FAIL, not noise.
  const reseeded = structuredClone(parked);
  reseeded.protocol.homeBack.dwells["1s"].seeds.summary.median = 1;
  const result = compareReports(report(metrics), report(comparablesOf([reseeded])));
  // The fixture holds only these phases, so every other metric is null on both sides.
  assert.deepEqual(
    result.rows
      .filter((row) => !row.pass && /homeBack|reconnect/u.test(row.id))
      .map((row) => row.id),
    ["N4/homeBack/dwell1s/seeds.median"],
  );
});

test("a run without --many-pane keeps the close-and-reopen metrics and adds no reconnect", () => {
  const ids = comparablesOf([{ panes: 4, protocol: {} }]).map((entry) => entry.id);
  assert.deepEqual(
    ids.filter((id) => /homeBack|reconnect/u.test(id)),
    ["N4/homeBack/cycleMs.median", "N4/homeBack/httpRequests.median", "N4/homeBack/bytesIn.median"],
  );
});

test("late chatty metrics appear only for a run that has the late phase (#994)", () => {
  const cpu = (total) => ({ total });
  const phase = (daemon) => ({
    cpu: {
      daemon: cpu(daemon),
      daemonDescendants: cpu(0),
      tmuxServer: cpu(1),
      client: cpu(5),
      wsBytesInPerSecond: cpu(1000),
    },
    echo: { latency: { summary: { median: 1, p95: 2 } }, timeouts: 0, failures: 0 },
  });
  const probePhase = (daemon) => ({
    cpu: { probe: cpu(3), daemon: cpu(daemon) },
    echo: { latency: { summary: { median: 1, p95: 2 } }, timeouts: 0, missing: 0 },
  });
  const plain = {
    panes: 24,
    protocol: { steadyChatty: phase(30), steadyQuiet: phase(0) },
    probe: { ready: { openMs: 90 }, chatty: probePhase(33), quiet: probePhase(0) },
  };
  const late = {
    ...plain,
    protocol: { ...plain.protocol, steadyChattyLate: phase(31) },
    probe: { ...plain.probe, chattyLate: probePhase(34) },
  };
  const ids = (run) => comparablesOf([run]).map((entry) => entry.id);
  assert.equal(
    ids(plain).some((id) => /late/i.test(id)),
    false,
  );
  const added = ids(late).filter((id) => !ids(plain).includes(id));
  assert.deepEqual(added, [
    "N24/steadyChattyLate/cpu.daemon",
    "N24/steadyChattyLate/cpu.daemonDescendants",
    "N24/steadyChattyLate/cpu.tmuxServer",
    "N24/steadyChattyLate/cpu.client",
    "N24/steadyChattyLate/wsBytesInPerSecond",
    "N24/steadyChattyLate/echo.median",
    "N24/steadyChattyLate/echo.p95",
    "N24/steadyChattyLate/echo.timeouts",
    "N24/steadyChattyLate/echo.failures",
    "N24/probe/chattyLate/cpu.probe",
    "N24/probe/chattyLate/cpu.daemon",
    "N24/probe/chattyLate/echo.median",
    "N24/probe/chattyLate/echo.p95",
    "N24/probe/chattyLate/echo.timeouts",
    "N24/probe/chattyLate/echo.missing",
  ]);
  const value = (id) => comparablesOf([late]).find((entry) => entry.id === id)?.value;
  assert.equal(value("N24/steadyChatty/cpu.daemon"), 30);
  assert.equal(value("N24/steadyChattyLate/cpu.daemon"), 31);
  assert.equal(value("N24/probe/chatty/cpu.daemon"), 33);
  assert.equal(value("N24/probe/chattyLate/cpu.daemon"), 34);
  // Every metric the plain run has keeps its id and value.
  for (const entry of comparablesOf([plain]))
    assert.deepEqual(
      comparablesOf([late]).find((other) => other.id === entry.id),
      entry,
    );
});
