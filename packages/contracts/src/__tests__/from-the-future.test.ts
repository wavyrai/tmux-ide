import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApplicationShellTerminalInventorySchemaZ,
  ApplicationShellTerminalResourceSchemaZ,
  TerminalResourceAttachabilitySchemaZ,
  TerminalResourceUnavailableReasonSchemaZ,
} from "../application-shell.ts";
import { ChatLaneServerFrameSchemaZ } from "../chat.ts";
import {
  DaemonEventAgentsChangedFrameSchemaZ,
  DaemonEventResourceKindSchemaZ,
  DaemonEventServerFrameSchemaZ,
  DaemonEventSnapshotRequiredFrameSchemaZ,
  PushedAgentSchemaZ,
} from "../daemon-events.ts";
import {
  PaneStreamLayoutFrameSchemaZ,
  PaneStreamPaneFaultFrameSchemaZ,
  PaneStreamServerFrameSchemaZ,
} from "../pane-stream.ts";
import {
  REMOTE_BRIDGE_FEATURES,
  RemoteBridgeServerFrameSchemaZ,
  RemoteClipboardRefusedSchemaZ,
} from "../remote-bridge.ts";
import {
  TmuxServerDescriptorSchemaZ,
  TmuxServerOfflineReasonSchemaZ,
  TmuxServerSessionFaviconMimeSchemaZ,
  TmuxServerSessionsResourceV3SchemaZ,
  TmuxServersResourceSchemaZ,
} from "../tmux-server-scope.ts";
import {
  SavedMachineRegistryKeepSchema,
  SavedMachineRegistryReadSchema,
  SavedMachineRegistrySchema,
} from "../saved-machines.ts";
import { chatServerSets, literal } from "./chat-server-sets.ts";

/**
 * Example messages of a later daemon (#1190), which the Mac app's tests read
 * too. The contract is the sender's side and stays strict: it must refuse each
 * of them, and take it once the later value is one of today's. So a set that
 * the contract gains needs an example here, and then a reader that knows what
 * to do with a value it does not know.
 */

const LATER = "from_the_future";
interface Example {
  readonly adds: string;
  readonly now: string;
  readonly frame: unknown;
}

function examples(name: string): Example[] {
  const path = new URL(`../../fixtures/from-the-future/${name}.json`, import.meta.url);
  return (JSON.parse(readFileSync(path, "utf8")) as { examples: Example[] }).examples;
}

function today({ frame, now }: Example): unknown {
  return JSON.parse(JSON.stringify(frame).replaceAll(JSON.stringify(LATER), JSON.stringify(now)));
}

interface Wire {
  readonly schema: { safeParse(value: unknown): { success: boolean; error?: unknown } };
  /** Every set of values in what the daemon sends on it, read from the zod schemas. */
  readonly sets: Record<string, readonly unknown[]>;
}

const layout = PaneStreamLayoutFrameSchemaZ.shape;
const layoutPane = layout.panes.element.shape;
const fault = PaneStreamPaneFaultFrameSchemaZ.shape;

/**
 * The pane stream's sets are those of its layouts and pane faults. What it
 * carries besides (terminal contents, images, input rights, answers to
 * commands) stays exact for every reader.
 */
const wires: Record<string, Wire> = {
  chat: { schema: ChatLaneServerFrameSchemaZ, sets: chatServerSets },
  events: {
    schema: DaemonEventServerFrameSchemaZ,
    sets: {
      "frame type": DaemonEventServerFrameSchemaZ.options.map(literal),
      resource: DaemonEventResourceKindSchemaZ.options,
      "snapshot reason": DaemonEventSnapshotRequiredFrameSchemaZ.shape.reason.options,
    },
  },
  "pane-stream": {
    schema: PaneStreamServerFrameSchemaZ,
    sets: {
      "frame type": PaneStreamServerFrameSchemaZ.options.map(literal),
      "pane fault reason": fault.reason.options,
      "pane hold reason": fault.why.unwrap().options,
      "border status": layout.paneBorderStatus.unwrap().options,
      "copy mode keys": layout.modeKeys.unwrap().options,
      "name source": layoutPane.displayNameSource.unwrap().unwrap().options,
      "browser kind": layoutPane.browserKind.unwrap().unwrap().options,
      "chat harness": layoutPane.chat.unwrap().unwrap().shape.harness.options,
    },
  },
  bridge: {
    schema: RemoteBridgeServerFrameSchemaZ,
    sets: {
      "frame type": RemoteBridgeServerFrameSchemaZ.options.map(literal),
      feature: REMOTE_BRIDGE_FEATURES,
      "refusal reason": [RemoteClipboardRefusedSchemaZ.shape.reason.value],
    },
  },
  servers: {
    schema: TmuxServersResourceSchemaZ,
    sets: {
      state: TmuxServerDescriptorSchemaZ.options.map((option) => option.shape.state.value),
      reason: TmuxServerOfflineReasonSchemaZ.options,
    },
  },
  sessions: {
    schema: TmuxServerSessionsResourceV3SchemaZ,
    sets: { "favicon type": TmuxServerSessionFaviconMimeSchemaZ.options },
  },
  agents: {
    schema: DaemonEventAgentsChangedFrameSchemaZ,
    sets: {
      "agent type": PushedAgentSchemaZ.shape.harness.options,
      activity: PushedAgentSchemaZ.shape.activity.options,
      "team source": PushedAgentSchemaZ.shape.team.unwrap().shape.source.options,
    },
  },
  terminals: {
    schema: ApplicationShellTerminalInventorySchemaZ,
    sets: {
      kind: ApplicationShellTerminalResourceSchemaZ.shape.kind.options,
      status: TerminalResourceAttachabilitySchemaZ.options.map(
        (option) => option.shape.status.value,
      ),
      "unavailable reason": TerminalResourceUnavailableReasonSchemaZ.options,
    },
  },
};

describe.each(Object.entries(wires))("%s messages from the future", (name, { schema, sets }) => {
  it.each(examples(name))("differ from today's only in the $adds (not $now)", (example) => {
    expect(schema.safeParse(example.frame).success).toBe(false);
    expect(schema.safeParse(today(example)).error).toBeUndefined();
    expect(sets[example.adds]).toContain(example.now);
  });

  it("cover every set of values a daemon sends", () => {
    const covered = new Set(examples(name).map((example) => example.adds));
    expect(Object.keys(sets).filter((set) => !covered.has(set))).toEqual([]);
  });
});

describe("saved machines from the future", () => {
  const file = JSON.parse(
    readFileSync(
      new URL("../../fixtures/from-the-future/saved-machines.json", import.meta.url),
      "utf8",
    ),
  ) as { registry: { machines: object[] }; refused: unknown };
  const today = {
    version: 1,
    machines: file.registry.machines.map((machine) => ({ ...machine, [LATER]: undefined })),
  };

  it("are refused from a client, read without the later fields, and kept whole for a writer", () => {
    expect(SavedMachineRegistrySchema.safeParse(file.registry).success).toBe(false);
    const now = JSON.parse(JSON.stringify(today));
    expect(SavedMachineRegistrySchema.safeParse(now).success).toBe(true);
    expect(SavedMachineRegistrySchema.safeParse({ ...now, [LATER]: 1 }).success).toBe(false);
    const read = SavedMachineRegistryReadSchema.parse(file.registry);
    expect(read).toEqual(today);
    expect(JSON.stringify(read)).not.toContain(LATER);
    expect(SavedMachineRegistryKeepSchema.parse(file.registry)).toEqual(file.registry);
  });
  it("are refused by every reader when their version says they reach machines another way", () => {
    for (const schema of [SavedMachineRegistryReadSchema, SavedMachineRegistryKeepSchema])
      expect(schema.safeParse(file.refused).success).toBe(false);
  });
  it("still need unique names", () => {
    const machines = file.registry.machines.map((machine) => ({ ...machine, label: "Same" }));
    for (const schema of [SavedMachineRegistryReadSchema, SavedMachineRegistryKeepSchema])
      expect(schema.safeParse({ ...file.registry, machines }).success).toBe(false);
  });
});
