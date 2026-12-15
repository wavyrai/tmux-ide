// Card #979: summarizes one native-idle-fleet.mjs run (harness.json and
// rust.json in its report directory) per phase: the app's requests by path and
// the periodic ones, each saved machine's HTTP on the wire, each daemon's CPU
// and tmux spawns, and how long each scripted change took to show.
//
//   node apps/tmux-gpui/bridge/manual/native-idle-fleet-report.mjs REPORT_DIR...
import process from "node:process";
import console from "node:console";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { percentile } from "../performance/many-pane/stats.mjs";

const PHASES = ["home", "session", "events"];
const round = (n, d = 2) => (n === null || Number.isNaN(n) ? null : Number(n.toFixed(d)));

/** Paths seen at least 3 times, with the gaps between them. */
export function periodic(entries) {
  const byPath = new Map();
  for (const { at, path } of entries) byPath.set(path, [...(byPath.get(path) ?? []), at]);
  const out = {};
  for (const [path, times] of byPath) {
    if (times.length < 3) continue;
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    out[path] = {
      count: times.length,
      medianGapMs: percentile(gaps, 50),
      minGapMs: Math.min(...gaps),
      maxGapMs: Math.max(...gaps),
    };
  }
  return out;
}
const count = (entries) => {
  const out = {};
  for (const { path } of entries) out[path] = (out[path] ?? 0) + 1;
  return out;
};
/** The tmux command a daemon spawn ran, from the wrapper's logged argv. */
export function tmuxCommand(line) {
  const plain = line.replaceAll("\\", "").replaceAll("'", "");
  if (/list-panes\s+-a\b/u.test(plain)) return "list-panes -a";
  const tokens = plain.split(/\s+/u);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (["-S", "-L", "-f"].includes(t)) i++;
    else if (t === "-C" || t === "-CC") return "control client (-C)";
    else if (t === "if-shell") {
      // The daemon's stale-server guard: if-shell -F <condition> <command>.
      i += 2;
    } else if (t.startsWith("-") || t.startsWith("#{") || t === ";") continue;
    else return t;
  }
  return "?";
}
export function summarize(dir) {
  const harness = JSON.parse(readFileSync(join(dir, "harness.json"), "utf8"));
  const rust = JSON.parse(readFileSync(join(dir, "rust.json"), "utf8"));
  const machines = harness.machines;
  const out = {
    dir,
    passed: harness.receipt.passed,
    cleanup: harness.receipt.cleanup,
    loads: harness.receipt.loads,
    startup: { appRequests: rust.startup.total, byPath: rust.startup.byPath },
    phases: {},
  };
  for (const name of PHASES) {
    const phase = rust[name];
    const { start, end } = phase;
    const minutes = (end - start) / 60000;
    const app = phase.requests.log.map(([at, path]) => ({ at, path }));
    const wire = harness.wire.filter((w) => w.at >= start && w.at <= end);
    const marks = Object.fromEntries(
      harness.marks.filter((m) => m.phase === name).map((m) => [m.edge, m]),
    );
    const daemons = {};
    for (const m of machines) {
      const samples = harness.cpuSamples.filter(
        (s) => s.at >= start - 500 && s.at <= end + 500 && s[m.daemonPid] !== undefined,
      );
      // 10 s windows: ps reports CPU time in 10 ms steps, too coarse for 1 s.
      const rates = [];
      for (let i = 10; i < samples.length; i += 10)
        rates.push(
          ((samples[i][m.daemonPid] - samples[i - 10][m.daemonPid]) /
            ((samples[i].at - samples[i - 10].at) / 1000)) *
            100,
        );
      const first = samples[0],
        last = samples.at(-1);
      const mean =
        first && last && last.at > first.at
          ? ((last[m.daemonPid] - first[m.daemonPid]) / ((last.at - first.at) / 1000)) * 100
          : null;
      const tmuxMean =
        first && last && last.at > first.at
          ? ((last[m.tmuxPid] - first[m.tmuxPid]) / ((last.at - first.at) / 1000)) * 100
          : null;
      const from = marks.START?.spawns[m.name],
        to = marks.END?.spawns[m.name];
      const lines = (harness.spawnCommands[m.name] ?? []).slice(from, to);
      const commands = {};
      for (const line of lines) {
        const c = tmuxCommand(line);
        commands[c] = (commands[c] ?? 0) + 1;
      }
      // Spawns per 10 s window, when the run sampled them (from the second pair on).
      const timeline = [];
      for (let i = 10; i < samples.length; i += 10)
        if (samples[i].spawns && samples[i - 10].spawns)
          timeline.push(samples[i].spawns[m.name] - samples[i - 10].spawns[m.name]);
      daemons[m.name] = {
        cpuP50: round(percentile(rates, 50)),
        cpuMean: round(mean),
        cpuWindows: rates.length,
        tmuxServerCpuMean: round(tmuxMean),
        spawns: to - from,
        spawnsPerMinute: round((to - from) / minutes, 1),
        spawnCommands: commands,
        spawnsPer10s: timeline,
      };
    }
    const http = wire.filter((w) => !w.upgrade);
    const result = {
      seconds: round((end - start) / 1000, 1),
      app: { total: app.length, lost: phase.lost, byPath: count(app), periodic: periodic(app) },
      wire: Object.fromEntries(
        machines
          .filter((m) => m.name !== "local")
          .map((m) => {
            const mine = http.filter((w) => w.machine === m.name);
            return [
              m.name,
              {
                total: mine.length,
                byPath: count(mine),
                periodic: periodic(mine),
                upgrades: wire.filter((w) => w.machine === m.name && w.upgrade).length,
              },
            ];
          }),
      ),
      daemons,
      visibleChanges: phase.changes.length,
    };
    if (name === "events") result.events = timeline(harness.events, phase, app, http);
    out.phases[name] = result;
  }
  return out;
}
/** Each scripted change: when it showed, and the requests in the 4 s after it. */
function timeline(events, phase, app, http) {
  const shown = (event) => {
    let before = null;
    for (const change of phase.changes) {
      if (change.at < event.at) {
        before = change;
        continue;
      }
      const agentRow = (c) =>
        (c?.agents ?? []).find((r) => r.startsWith(`${event.agent}|`)) ?? null;
      if (event.kind === "flip") {
        const row = agentRow(change);
        if (row && row.split("|")[1].toLowerCase() === event.state)
          return { ms: change.at - event.at, row };
        if (row && before && row !== agentRow(before) && !row.toLowerCase().includes("working"))
          return { ms: change.at - event.at, row };
      } else {
        const has = change.groups.some((g) => g.includes(event.session));
        if (has === (event.kind === "add")) return { ms: change.at - event.at };
      }
    }
    return null;
  };
  return events.map((event) => {
    const window = (e) => e.at >= event.at && e.at < event.at + 4000;
    return {
      offsetS: round(event.offsetMs / 1000, 1),
      kind: event.kind,
      machine: event.machine,
      what: event.agent ? `${event.agent} -> ${event.state}` : event.session,
      failed: event.failed,
      shown: shown(event),
      appRequests: count(app.filter(window)),
      wireRequests: count(http.filter(window).map((w) => ({ path: `${w.machine} ${w.path}` }))),
    };
  });
}
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const dir of process.argv.slice(2)) {
    const summary = summarize(dir);
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 1));
    console.log(JSON.stringify(summary, null, 1));
  }
}
