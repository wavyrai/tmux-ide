import { manualPaneTeamStamp } from "../attachments/manual-pane-team.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatId } from "@tmux-ide/contracts";
import { bindChatPane, unbindChatPane } from "../protocol/chat-option.ts";
import type { AgentManifest } from "../../tui/detect/manifest.ts";
import type { ProcEntry } from "../../tui/detect/process-tree.ts";
import { createTmuxAgentStatusProbe } from "../attachments/agent-status-probe.ts";

const AGENT_FIELD_SEPARATOR = "|tmux-ide-agent-field-v1|";
const AGENT_LINE_SENTINEL = "tmux-ide-agent-v1";

function optionsLine(
  paneId: string,
  fields: {
    state?: string;
    statusText?: string;
    displayName?: string;
    hint?: string;
    pid?: string;
  } = {},
): string {
  return [
    paneId,
    fields.state ?? "",
    fields.statusText ?? "",
    fields.displayName ?? "",
    fields.hint ?? "",
    fields.pid ?? "0",
    AGENT_LINE_SENTINEL,
  ].join(AGENT_FIELD_SEPARATOR);
}

/** A tuned manifest that reports `blocked` when the screen contains "PROMPT?". */
const CLAUDE_MANIFEST: AgentManifest = {
  id: "claude",
  commands: ["claude"],
  states: { blocked: { any: [{ region: "bottom", contains: "PROMPT?" }] } },
  confidence: "tuned",
};
const SHELL_MANIFEST: AgentManifest = { id: "shell", commands: ["sh", "bash", "zsh"], states: {} };
const MANIFESTS = [CLAUDE_MANIFEST, SHELL_MANIFEST];

const NOW = 2_000_000;

function rejectOnAbort(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new DOMException("aborted", "AbortError"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

describe("createTmuxAgentStatusProbe", () => {
  it("returns no facts and issues no tmux calls for an empty pane set", async () => {
    const runs: string[][] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) => {
        runs.push([...argv]);
        return "";
      },
    });
    const facts = await probe.probe({ sessionId: "$1", panes: [], nowSec: NOW });
    expect(facts.size).toBe(0);
    expect(runs).toEqual([]);
  });

  it("takes fresh authority and never captures the pane", async () => {
    const captures: string[] = [];
    let processTableReads = 0;
    const probe = createTmuxAgentStatusProbe({
      run: (argv) =>
        argv[0] === "list-panes"
          ? optionsLine("%3", {
              state: `working:${NOW}`,
              statusText: "building",
              displayName: "Fable",
              pid: "4242",
            }) + "\n"
          : "",
      capture: (paneId) => {
        captures.push(paneId);
        return "";
      },
      readProcessTable: () => {
        processTableReads += 1;
        return [];
      },
      manifests: MANIFESTS,
    });

    const facts = await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Agent" }],
      nowSec: NOW,
    });

    expect(facts.get("%3")).toEqual({
      agentKind: "claude",
      agentStateRaw: `working:${NOW}`,
      agentStatusTextRaw: "building",
      agentDisplayNameRaw: "Fable",
      agentScrapeState: null,
    });
    // Fresh authority skips the scrape entirely.
    expect(captures).toEqual([]);
    expect(processTableReads).toBe(0);
  });

  it("keeps a version-shaped authoritative agent identity without steady-state ps reads", async () => {
    let pid = 4242;
    let processTableReads = 0;
    const captures: string[] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) =>
        argv[0] === "list-panes"
          ? optionsLine("%3", { state: `done:${NOW}`, pid: String(pid) }) + "\n"
          : "",
      capture: (paneId) => {
        captures.push(paneId);
        return "";
      },
      readProcessTable: () => {
        processTableReads += 1;
        return pid === 4242
          ? [{ pid: 4242, ppid: 1, command: "claude" }]
          : [{ pid, ppid: 1, command: "zsh" }];
      },
      manifests: MANIFESTS,
    });
    const panes = [{ runtimePaneId: "%3", currentCommand: "2.1.247", title: "Claude" }];

    const first = await probe.probe({ sessionId: "$1", panes, nowSec: NOW });
    const second = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 1 });

    expect(first.get("%3")).toMatchObject({ agentKind: "claude", agentScrapeState: null });
    expect(second.get("%3")).toMatchObject({ agentKind: "claude", agentScrapeState: null });
    expect(captures).toEqual([]);
    expect(processTableReads).toBe(1);

    // Reusing the pane id and shallow version-shaped command must not preserve
    // Claude identity after tmux replaces the underlying process.
    pid = 5252;
    const replacement = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 2 });
    expect(replacement.get("%3")).toMatchObject({ agentKind: null, agentScrapeState: null });
    expect(processTableReads).toBe(2);
  });

  it("scrapes a recognized agent when authority is absent or stale", async () => {
    const table: ProcEntry[] = [{ pid: 4242, ppid: 1, command: "node /x/bin/claude --foo" }];
    let processTableReads = 0;
    const probe = createTmuxAgentStatusProbe({
      run: (argv) =>
        argv[0] === "list-panes"
          ? [
              // stale working -> scrape
              optionsLine("%3", { state: `working:${NOW - 700}`, pid: "4242" }),
              // no authority at all -> scrape
              optionsLine("%4", { pid: "4242" }),
            ].join("\n") + "\n"
          : "",
      capture: () => "line one\nPROMPT? waiting\n",
      readProcessTable: () => {
        processTableReads += 1;
        return table;
      },
      manifests: MANIFESTS,
    });

    const facts = await probe.probe({
      sessionId: "$1",
      panes: [
        { runtimePaneId: "%3", currentCommand: "node", title: "Agent" },
        { runtimePaneId: "%4", currentCommand: "node", title: "Agent" },
      ],
      nowSec: NOW,
    });

    expect(facts.get("%3")).toMatchObject({
      agentKind: "claude",
      agentScrapeState: "blocked",
      agentStateRaw: `working:${NOW - 700}`,
    });
    expect(facts.get("%4")).toMatchObject({
      agentKind: "claude",
      agentScrapeState: "blocked",
      agentStateRaw: null,
    });
    // The `ps` read is shared across both scraped panes — taken at most once.
    expect(processTableReads).toBe(1);
  });

  it("classifies an unrecognized / shell pane as unknown without capturing", async () => {
    const captures: string[] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) => (argv[0] === "list-panes" ? optionsLine("%9", { pid: "10" }) + "\n" : ""),
      capture: (paneId) => {
        captures.push(paneId);
        return "";
      },
      readProcessTable: () => [{ pid: 10, ppid: 1, command: "zsh" }],
      manifests: MANIFESTS,
    });

    const facts = await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%9", currentCommand: "zsh", title: "Shell" }],
      nowSec: NOW,
    });

    expect(facts.get("%9")).toMatchObject({ agentKind: null, agentScrapeState: "unknown" });
    // A shell/no-match pane never triggers a capture round-trip.
    expect(captures).toEqual([]);
  });

  it("reuses a cached scrape verdict inside the TTL window instead of re-capturing", async () => {
    const table: ProcEntry[] = [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }];
    const captures: string[] = [];
    let processTableReads = 0;
    const probe = createTmuxAgentStatusProbe({
      run: (argv) => (argv[0] === "list-panes" ? optionsLine("%3", { pid: "4242" }) + "\n" : ""),
      capture: (paneId) => {
        captures.push(paneId);
        return "PROMPT? waiting\n";
      },
      readProcessTable: () => {
        processTableReads += 1;
        return table;
      },
      manifests: MANIFESTS,
      scrapeCacheTtlSeconds: 5,
    });
    const panes = [{ runtimePaneId: "%3", currentCommand: "node", title: "Agent" }];

    const first = await probe.probe({ sessionId: "$1", panes, nowSec: NOW });
    const second = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 3 });
    expect(first.get("%3")).toMatchObject({ agentScrapeState: "blocked" });
    expect(second.get("%3")).toMatchObject({ agentScrapeState: "blocked" });
    // One capture and one ps read serve both reads inside the TTL window.
    expect(captures).toEqual(["%3"]);
    expect(processTableReads).toBe(1);

    // Past the TTL both are re-taken.
    const third = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 9 });
    expect(third.get("%3")).toMatchObject({ agentScrapeState: "blocked" });
    expect(captures).toEqual(["%3", "%3"]);
    expect(processTableReads).toBe(2);
  });

  it("invalidates a cached verdict when the pane command changes", async () => {
    const captures: string[] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) => (argv[0] === "list-panes" ? optionsLine("%3", { pid: "4242" }) + "\n" : ""),
      capture: (paneId) => {
        captures.push(paneId);
        return "PROMPT? waiting\n";
      },
      readProcessTable: () => [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }],
      manifests: MANIFESTS,
    });

    await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%3", currentCommand: "node", title: "Agent" }],
      nowSec: NOW,
    });
    // Same pane, same TTL window, different foreground command -> re-scrape.
    await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Agent" }],
      nowSec: NOW + 1,
    });
    expect(captures).toEqual(["%3", "%3"]);
  });

  it("drops a pane's cached verdict once fresh authority reappears", async () => {
    let state = "";
    const captures: string[] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) =>
        argv[0] === "list-panes" ? optionsLine("%3", { state, pid: "4242" }) + "\n" : "",
      capture: (paneId) => {
        captures.push(paneId);
        return "PROMPT? waiting\n";
      },
      readProcessTable: () => [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }],
      manifests: MANIFESTS,
      scrapeCacheTtlSeconds: 1_000_000,
    });
    const panes = [{ runtimePaneId: "%3", currentCommand: "node", title: "Agent" }];

    await probe.probe({ sessionId: "$1", panes, nowSec: NOW });
    expect(captures).toEqual(["%3"]);

    // A fresh stamp lands: authority wins and evicts the cached verdict...
    state = `working:${NOW + 1}`;
    const withAuthority = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 1 });
    expect(withAuthority.get("%3")).toMatchObject({ agentScrapeState: null });

    // ...so when the stamp goes stale the pane is re-scraped, not served the
    // pre-authority verdict from the (still unexpired) cache.
    state = "";
    await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 2 });
    expect(captures).toEqual(["%3", "%3"]);
  });

  it("bounds captures per probe and rotates the budget across reads", async () => {
    const table: ProcEntry[] = [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }];
    const paneIds = ["%1", "%2", "%3", "%4", "%5", "%6"];
    const capturesByProbe: string[][] = [];
    let captures: string[] = [];
    const probe = createTmuxAgentStatusProbe({
      run: (argv) =>
        argv[0] === "list-panes"
          ? paneIds.map((id) => optionsLine(id, { pid: "4242" })).join("\n") + "\n"
          : "",
      capture: (paneId) => {
        captures.push(paneId);
        return "PROMPT? waiting\n";
      },
      readProcessTable: () => table,
      manifests: MANIFESTS,
      scrapeCaptureBudget: 2,
      scrapeCacheTtlSeconds: 5,
    });
    const panes = paneIds.map((id) => ({
      runtimePaneId: id,
      currentCommand: "node",
      title: "Agent",
    }));
    const read = async (nowSec: number) => {
      captures = [];
      const facts = await probe.probe({ sessionId: "$1", panes, nowSec });
      capturesByProbe.push(captures);
      return facts;
    };

    // Read 1: two captures; the four budget-skipped panes are honestly unknown.
    const first = await read(NOW);
    expect(capturesByProbe[0]).toEqual(["%1", "%2"]);
    expect(first.get("%1")).toMatchObject({ agentScrapeState: "blocked" });
    expect(first.get("%3")).toMatchObject({ agentScrapeState: "unknown" });
    expect(first.get("%6")).toMatchObject({ agentScrapeState: "unknown" });

    // Reads 2-3 (inside the TTL): the never-scraped panes go first, cached
    // verdicts ride free, and the whole session converges without any read
    // paying more than the budget.
    const second = await read(NOW + 1);
    expect(capturesByProbe[1]).toEqual(["%3", "%4"]);
    expect(second.get("%1")).toMatchObject({ agentScrapeState: "blocked" });
    const third = await read(NOW + 2);
    expect(capturesByProbe[2]).toEqual(["%5", "%6"]);
    expect(third.get("%6")).toMatchObject({ agentScrapeState: "blocked" });

    // Read 4: everything cached, zero captures.
    const fourth = await read(NOW + 3);
    expect(capturesByProbe[3]).toEqual([]);
    for (const id of paneIds) {
      expect(fourth.get(id)).toMatchObject({ agentScrapeState: "blocked" });
    }

    // Past the TTL, refresh is still bounded and a budget-skipped pane keeps
    // its previous verdict (a few seconds stale beats flapping to unknown).
    const fifth = await read(NOW + 10);
    expect(capturesByProbe[4]).toHaveLength(2);
    for (const id of paneIds) {
      expect(fifth.get(id)).toMatchObject({ agentScrapeState: "blocked" });
    }
  });

  it("degrades cleanly when the option query fails", async () => {
    const probe = createTmuxAgentStatusProbe({
      run: () => null,
      readProcessTable: () => [],
      manifests: MANIFESTS,
    });
    const facts = await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%3", currentCommand: "sh", title: "Shell" }],
      nowSec: NOW,
    });
    // No options + shell command -> unknown, no throw.
    expect(facts.get("%3")).toMatchObject({
      agentStateRaw: null,
      agentStatusTextRaw: null,
      agentDisplayNameRaw: null,
      agentScrapeState: "unknown",
    });
  });

  it("single-flights concurrent ps and capture misses without stale overwrite", async () => {
    let optionsReads = 0;
    let processReads = 0;
    let captures = 0;
    let state = "";
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => (releaseCapture = resolve));
    const probe = createTmuxAgentStatusProbe({
      run: async () => {
        optionsReads += 1;
        return `${optionsLine("%3", { state, pid: "4242" })}\n`;
      },
      readProcessTable: async () => {
        processReads += 1;
        return [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }];
      },
      capture: async () => {
        captures += 1;
        await captureGate;
        return "PROMPT? waiting\n";
      },
      manifests: MANIFESTS,
      scrapeCacheTtlSeconds: 1_000,
    });
    const input = {
      sessionId: "$1",
      panes: [{ runtimePaneId: "%3", currentCommand: "node", title: "Agent" }],
      nowSec: NOW,
    };

    const older = probe.probe(input);
    const concurrent = probe.probe(input);
    await Promise.resolve();
    releaseCapture();
    const [first, second] = await Promise.all([older, concurrent]);
    expect(first.get("%3")?.agentScrapeState).toBe("blocked");
    expect(second.get("%3")?.agentScrapeState).toBe("blocked");
    expect({ optionsReads, processReads, captures }).toEqual({
      optionsReads: 2,
      processReads: 1,
      captures: 1,
    });

    state = `working:${NOW + 1}`;
    await probe.probe({ ...input, nowSec: NOW + 1 });
    state = "";
    await probe.probe({ ...input, nowSec: NOW + 2 });
    expect(captures).toBe(2);
  });

  it("aborts at options, ps, and capture without committing partial cache state", async () => {
    const panes = [{ runtimePaneId: "%3", currentCommand: "node", title: "Agent" }];

    for (const phase of ["options", "ps", "capture"] as const) {
      let processReads = 0;
      let captures = 0;
      let phaseStarted!: () => void;
      const didStartPhase = new Promise<void>((resolve) => (phaseStarted = resolve));
      const probe = createTmuxAgentStatusProbe({
        run: async (_argv, signal) => {
          if (phase === "options") {
            phaseStarted();
            return rejectOnAbort(signal);
          }
          return `${optionsLine("%3", { pid: "4242" })}\n`;
        },
        readProcessTable: async (signal) => {
          processReads += 1;
          if (phase === "ps" && processReads === 1) {
            phaseStarted();
            return rejectOnAbort(signal);
          }
          return [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }];
        },
        capture: async (_paneId, _lines, signal) => {
          captures += 1;
          if (phase === "capture" && captures === 1) {
            phaseStarted();
            return rejectOnAbort(signal);
          }
          return "PROMPT? waiting\n";
        },
        manifests: MANIFESTS,
      });
      const abort = new AbortController();
      const pending = probe.probe({ sessionId: "$1", panes, nowSec: NOW }, abort.signal);
      await didStartPhase;
      abort.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });

      if (phase === "options") continue;
      const recovered = await probe.probe({ sessionId: "$1", panes, nowSec: NOW + 1 });
      expect(recovered.get("%3")?.agentScrapeState).toBe("blocked");
      if (phase === "ps") expect(processReads).toBe(2);
      if (phase === "capture") expect(captures).toBe(2);
    }
  });

  it("commits a multi-pane scrape transaction only after every pane completes", async () => {
    let processReads = 0;
    const captures: string[] = [];
    let screenA = "PROMPT? old verdict\n";
    let firstBStarted!: () => void;
    const didStartFirstB = new Promise<void>((resolve) => (firstBStarted = resolve));
    let firstB = true;
    const probe = createTmuxAgentStatusProbe({
      run: async () =>
        [optionsLine("%3", { pid: "4242" }), optionsLine("%4", { pid: "4242" })].join("\n") + "\n",
      readProcessTable: async () => {
        processReads += 1;
        return [{ pid: 4242, ppid: 1, command: "node /x/bin/claude" }];
      },
      capture: async (paneId, _lines, signal) => {
        captures.push(paneId);
        if (paneId === "%3") return screenA;
        if (firstB) {
          firstB = false;
          firstBStarted();
          return rejectOnAbort(signal);
        }
        return "PROMPT? pane B\n";
      },
      manifests: MANIFESTS,
      scrapeCacheTtlSeconds: 1_000,
    });
    const input = {
      sessionId: "$1",
      panes: [
        { runtimePaneId: "%3", currentCommand: "node", title: "Agent A" },
        { runtimePaneId: "%4", currentCommand: "node", title: "Agent B" },
      ],
      nowSec: NOW,
    };

    const abort = new AbortController();
    const aborted = probe.probe(input, abort.signal);
    await didStartFirstB;
    abort.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    // Pane A completed before pane B aborted, but neither its verdict nor the
    // process table may survive the failed transaction.
    screenA = "new idle screen\n";
    const replacement = await probe.probe({ ...input, nowSec: NOW + 1 });
    expect(replacement.get("%3")?.agentScrapeState).toBe("idle");
    expect(replacement.get("%4")?.agentScrapeState).toBe("blocked");
    expect(processReads).toBe(2);
    expect(captures).toEqual(["%3", "%4", "%3", "%4"]);
  });
});
it("uses native viewer capture without stock marker writes, preserving scrape cache", async () => {
  let nativeCalls = 0,
    stockCalls = 0;
  const nativeIdentity = { serverEpoch: "11111111-1111-4111-8111-111111111111", paneBirthId: "7" };
  const probe = createTmuxAgentStatusProbe({
    run: async () => optionsLine("%3", { pid: "4242" }),
    readProcessTable: async () => [],
    manifests: MANIFESTS,
    capture: async () => {
      stockCalls++;
      return "";
    },
    captureNative: async (pane) => {
      nativeCalls++;
      expect(pane.nativeIdentity).toEqual(nativeIdentity);
      return { output: "PROMPT? waiting\n" };
    },
  });
  const input = {
    sessionId: "$1",
    nowSec: NOW,
    panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Agent", nativeIdentity }],
  };
  expect((await probe.probe(input)).get("%3")?.agentScrapeState).toBe("blocked");
  await probe.probe({ ...input, nowSec: NOW + 1 });
  expect(nativeCalls).toBe(1);
  expect(stockCalls).toBe(0);
});
it("falls back only for predispatch native unavailability and never on capture failure", async () => {
  let stockCalls = 0,
    failed = false;
  const probe = createTmuxAgentStatusProbe({
    run: async () => optionsLine("%3", { pid: "4242" }),
    readProcessTable: async () => [],
    manifests: MANIFESTS,
    capture: async () => {
      stockCalls++;
      return "PROMPT?";
    },
    captureNative: async () => {
      if (failed) throw Error("attempted native failure");
      return null;
    },
  });
  const input = {
    sessionId: "$1",
    nowSec: NOW,
    panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Agent" }],
  };
  await probe.probe(input);
  expect(stockCalls).toBe(1);
  failed = true;
  await expect(probe.probe({ ...input, nowSec: NOW + 10 })).rejects.toThrow(
    "attempted native failure",
  );
  expect(stockCalls).toBe(1);
});

it("refreshes team naming independently from status and removes absent members", async () => {
  let present = true;
  const probe = createTmuxAgentStatusProbe({
    run: async () => optionsLine("%3", { state: `working:${NOW}`, pid: "4242" }),
    readTeamNames: async (panes) => {
      expect(panes).toEqual([{ runtimePaneId: "%3", pid: 4242 }]);
      return new Map(present ? [["%3", "researcher"]] : []);
    },
    manifests: MANIFESTS,
  });
  const input = {
    sessionId: "$1",
    panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Working" }],
    nowSec: NOW,
  };
  expect((await probe.probe(input)).get("%3")?.teamMemberName).toBe("researcher");
  present = false;
  expect((await probe.probe(input)).get("%3")?.teamMemberName).toBeUndefined();
});

it("prefers explicit grouping, retains native member naming, and clears stale membership", async () => {
  let stamp: string | undefined = manualPaneTeamStamp("Mixed crew", 4242);
  let present = true;
  const nativeTeam = {
    id: "team.1234567890123456",
    name: "Claude team",
    source: "claude-code" as const,
  };
  const probe = createTmuxAgentStatusProbe({
    run: async () =>
      optionsLine("%3", { state: `working:${NOW}`, pid: "4242" }).replace(
        AGENT_LINE_SENTINEL,
        `${stamp ?? ""}${AGENT_FIELD_SEPARATOR}${AGENT_LINE_SENTINEL}`,
      ),
    readTeamMemberships: async () =>
      new Map(present ? [["%3", { name: "reader", team: nativeTeam }]] : []),
    manifests: MANIFESTS,
  });
  const input = {
    sessionId: "$1",
    panes: [{ runtimePaneId: "%3", currentCommand: "claude", title: "Busy" }],
    nowSec: NOW,
  };
  expect((await probe.probe(input)).get("%3")).toMatchObject({
    teamMemberName: "reader",
    team: { name: "Mixed crew", source: "manual" },
    agentStateRaw: `working:${NOW}`,
  });
  stamp = undefined;
  expect((await probe.probe(input)).get("%3")?.team).toEqual(nativeTeam);
  present = false;
  const gone = (await probe.probe(input)).get("%3");
  expect(gone?.team).toBeUndefined();
  expect(gone?.teamMemberName).toBeUndefined();
});

describe("chat panes (#892)", () => {
  beforeEach(() => bindChatPane("chat_abc" as ChatId, process.pid));
  afterEach(() => unbindChatPane("chat_abc" as ChatId));
  const option = (pid: number, harness = "claude-code") =>
    JSON.stringify({ version: 1, pid, chatId: "chat_abc", harness });
  // tmux `qa` escapes the option as one argument.
  const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const withChat = (line: string, chat: string) =>
    line.replace(
      AGENT_LINE_SENTINEL,
      `${AGENT_FIELD_SEPARATOR}${chat}${AGENT_FIELD_SEPARATOR}${AGENT_LINE_SENTINEL}`,
    );

  it("ties the option to the line's own pane pid, not to the pid the option names", async () => {
    // A live process that is not this pane's, bound to its own chat: the
    // option names it, but the line's #{pane_pid} is another process.
    const foreign = process.ppid;
    bindChatPane("chat_foreign" as ChatId, foreign);
    try {
      const value = JSON.stringify({
        version: 1,
        pid: foreign,
        chatId: "chat_foreign",
        harness: "claude-code",
      });
      const line = withChat(
        optionsLine("%1", { state: `working:${NOW}`, pid: String(process.pid) }),
        quoted(value),
      );
      const probe = createTmuxAgentStatusProbe({
        run: async (argv) => (argv[0] === "list-panes" ? `${line}\n` : ""),
        readProcessTable: async () => [],
        manifests: MANIFESTS,
      });
      const facts = await probe.probe({
        sessionId: "$1",
        panes: [{ runtimePaneId: "%1", currentCommand: "node", title: "Claude Code" }],
        nowSec: NOW,
      });
      expect(facts.get("%1")?.agentStateRaw).toBe(`working:${NOW}`);
      expect(facts.get("%1")?.chatHarness).toBeUndefined();
    } finally {
      unbindChatPane("chat_foreign" as ChatId);
    }
  });

  it("gives no harness to a pane that stamps its own pid with a chat this daemon did not bind", async () => {
    const value = JSON.stringify({
      version: 1,
      pid: process.pid,
      chatId: "chat_madeup",
      harness: "claude-code",
    });
    const line = withChat(
      optionsLine("%1", { state: `working:${NOW}`, pid: String(process.pid) }),
      quoted(value),
    );
    const probe = createTmuxAgentStatusProbe({
      run: async (argv) => (argv[0] === "list-panes" ? `${line}\n` : ""),
      readProcessTable: async () => [],
      manifests: MANIFESTS,
    });
    const facts = await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%1", currentCommand: "node", title: "Claude Code" }],
      nowSec: NOW,
    });
    expect(facts.get("%1")?.chatHarness).toBeUndefined();
  });

  it("reads @tmux_ide_chat after the team field and gives a live chat pane its harness", async () => {
    const asked: string[][] = [];
    const pid = String(process.pid);
    const dead = 2 ** 31 - 2;
    const lines = [
      withChat(optionsLine("%1", { state: `working:${NOW}`, pid }), quoted(option(process.pid))),
      withChat(
        optionsLine("%2", { state: `working:${NOW}`, pid }),
        quoted(option(process.pid, "custom")),
      ),
      // Not the pane's own process, a dead one, a harness outside the contract, no option.
      withChat(
        optionsLine("%3", { state: `working:${NOW}`, pid }),
        quoted(option(process.pid + 1)),
      ),
      withChat(
        optionsLine("%4", { state: `working:${NOW}`, pid: String(dead) }),
        quoted(option(dead)),
      ),
      withChat(
        optionsLine("%5", { state: `working:${NOW}`, pid }),
        quoted(option(process.pid, "codex")),
      ),
      withChat(optionsLine("%6", { state: `working:${NOW}`, pid }), ""),
      // An older reply without the team and chat fields.
      optionsLine("%7", { state: `working:${NOW}`, pid }),
    ];
    const probe = createTmuxAgentStatusProbe({
      run: async (argv) => {
        asked.push([...argv]);
        return argv[0] === "list-panes" ? lines.join("\n") + "\n" : "";
      },
      readProcessTable: async () => [],
      manifests: MANIFESTS,
    });
    const panes = ["%1", "%2", "%3", "%4", "%5", "%6", "%7"].map((runtimePaneId) => ({
      runtimePaneId,
      currentCommand: "node",
      title: "Claude Code",
    }));
    const facts = await probe.probe({ sessionId: "$1", panes, nowSec: NOW });
    const format = asked.find((argv) => argv[0] === "list-panes")!.at(-1)!;
    expect(format.split(AGENT_FIELD_SEPARATOR).slice(-3)).toEqual([
      "#{@tmux_ide_team}",
      "#{qa:@tmux_ide_chat}",
      AGENT_LINE_SENTINEL,
    ]);
    expect(panes.map(({ runtimePaneId }) => facts.get(runtimePaneId)?.chatHarness)).toEqual([
      "claude-code",
      "custom",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // Every pane is still read.
    expect(panes.map(({ runtimePaneId }) => facts.get(runtimePaneId)?.agentStateRaw)).toEqual(
      panes.map(() => `working:${NOW}`),
    );
  });

  it("still reads the team stamp before the chat field", async () => {
    const pid = String(process.pid);
    const team = manualPaneTeamStamp("Chat crew", process.pid);
    const line = optionsLine("%1", { state: `working:${NOW}`, pid }).replace(
      AGENT_LINE_SENTINEL,
      `${team}${AGENT_FIELD_SEPARATOR}${quoted(option(process.pid))}${AGENT_FIELD_SEPARATOR}${AGENT_LINE_SENTINEL}`,
    );
    const probe = createTmuxAgentStatusProbe({
      run: async (argv) => (argv[0] === "list-panes" ? `${line}\n` : ""),
      readProcessTable: async () => [],
      manifests: MANIFESTS,
    });
    const facts = await probe.probe({
      sessionId: "$1",
      panes: [{ runtimePaneId: "%1", currentCommand: "node", title: "chat" }],
      nowSec: NOW,
    });
    expect(facts.get("%1")).toMatchObject({
      team: { name: "Chat crew", source: "manual" },
      chatHarness: "claude-code",
    });
  });
});
