import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ChatCommandRefusalSchemaZ,
  ChatCommandSchemaZ,
  ChatHarnessSchemaZ,
  ChatItemSchemaZ,
  ChatLaneClientFrameSchemaZ,
  ChatLaneServerFrameSchemaZ,
  ChatLoggedEventSchemaZ,
  ChatLoginReportSchemaZ,
  ChatPhaseSchemaZ,
  ChatSavingProblemSchemaZ,
  ChatStopReasonSchemaZ,
  ChatTitleSchemaZ,
  ChatToolKindSchemaZ,
  ChatToolStatusSchemaZ,
  ChatViewerCountEventSchemaZ,
  PermissionOptionKindSchemaZ,
  PermissionStateSchemaZ,
  type ChatItem,
  type ChatLaneClientFrame,
  type ChatLaneServerFrame,
  type ChatLoggedEvent,
  type ChatStatus,
} from "../chat.ts";

/**
 * The chat lane fixtures the Mac app's lane client tests read (#894):
 * `chat-lane-recorded.json`, recorded from the real daemon lane, and
 * `chat-lane-variants.json`, written by hand for what the fake agent can't
 * produce. Every frame must parse, and between them the two files must hold
 * every variant of the contract, so a variant added to `chat.ts` fails here
 * until a fixture has it.
 */

const RECORDED = "chat-lane-recorded.json";
const VARIANTS = "chat-lane-variants.json";

function load(name: string): unknown {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

interface RawFixture {
  server: unknown[];
  client: unknown[];
}

function rawRecorded(): RawFixture {
  const file = load(RECORDED) as {
    client: unknown[];
    follow: unknown[];
    resume: { frames: unknown[] };
    fresh: unknown[];
  };
  return { server: [...file.follow, ...file.resume.frames, ...file.fresh], client: file.client };
}

function rawVariants(): RawFixture {
  const file = load(VARIANTS) as RawFixture;
  return { server: file.server, client: file.client };
}

const literal = (option: { shape: { type: { value: string } } }) => option.shape.type.value;

/** The sets every fixture must cover between them, read from the zod schemas. */
const expected = {
  "server frame type": ChatLaneServerFrameSchemaZ.options.map(literal),
  "event type": [
    ...ChatLoggedEventSchemaZ.options.map(literal),
    ChatViewerCountEventSchemaZ.shape.type.value,
  ],
  "item type": ChatItemSchemaZ.options.map(literal),
  "tool kind": ChatToolKindSchemaZ.options,
  "tool status": ChatToolStatusSchemaZ.options,
  "permission state": PermissionStateSchemaZ.options.map((option) => option.shape.status.value),
  "permission option kind": PermissionOptionKindSchemaZ.options,
  phase: ChatPhaseSchemaZ.options,
  harness: ChatHarnessSchemaZ.options,
  "title source": ChatTitleSchemaZ.shape.source.options,
  "login kind": ChatLoginReportSchemaZ.options.map((option) => option.shape.kind.value),
  "stop reason": ChatStopReasonSchemaZ.options,
  "command type": ChatCommandSchemaZ.options.map(literal),
  "client frame type": ChatLaneClientFrameSchemaZ.options.map(literal),
  "refusal reason": ChatCommandRefusalSchemaZ.options,
  "saving reason": ChatSavingProblemSchemaZ.shape.reason.options,
  "subscribe.refused reason": ChatLaneServerFrameSchemaZ.options.flatMap((option) =>
    option.shape.type.value === "subscribe.refused" && "reason" in option.shape
      ? option.shape.reason.options
      : [],
  ),
} satisfies Record<string, readonly string[]>;

type SetName = keyof typeof expected;
type Seen = Record<SetName, Set<string>>;

function observe(server: ChatLaneServerFrame[], client: ChatLaneClientFrame[]): Seen {
  const seen = Object.fromEntries(
    Object.keys(expected).map((name) => [name, new Set<string>()]),
  ) as Seen;
  const status = (value: ChatStatus) => {
    seen.phase.add(value.phase);
    seen.harness.add(value.harness);
    seen["title source"].add(value.title.source);
    if (value.login !== null) seen["login kind"].add(value.login.kind);
    if (value.lastStopReason !== null) seen["stop reason"].add(value.lastStopReason);
  };
  const item = (value: ChatItem) => {
    seen["item type"].add(value.type);
    if (value.type === "tool") {
      seen["tool kind"].add(value.kind);
      seen["tool status"].add(value.status);
    }
    if (value.type === "permission") {
      seen["permission state"].add(value.state.status);
      for (const option of value.options) seen["permission option kind"].add(option.kind);
    }
  };
  const logged = (event: ChatLoggedEvent) => {
    seen["event type"].add(event.type);
    if (event.type === "item.upsert") item(event.item);
    if (event.type === "chat.state") status(event.status);
  };
  for (const frame of server) {
    seen["server frame type"].add(frame.type);
    if (frame.type === "snapshot") {
      status(frame.snapshot.status);
      for (const value of frame.snapshot.items) item(value);
    }
    if (frame.type === "catchup") for (const event of frame.events) logged(event);
    if (frame.type === "event") {
      if (frame.event.type === "viewer.count") seen["event type"].add(frame.event.type);
      else logged(frame.event);
    }
    if (frame.type === "history.saving" && frame.problem !== null)
      seen["saving reason"].add(frame.problem.reason);
    if (frame.type === "subscribe.refused") seen["subscribe.refused reason"].add(frame.reason);
    if (frame.type === "refused") seen["refusal reason"].add(frame.reason);
  }
  for (const frame of client) {
    seen["client frame type"].add(frame.type);
    if (frame.type === "command") seen["command type"].add(frame.command.type);
  }
  return seen;
}

/** Each variant no frame holds, with the file to add it to. */
function missingVariants(server: ChatLaneServerFrame[], client: ChatLaneClientFrame[]): string[] {
  const seen = observe(server, client);
  return (Object.keys(expected) as SetName[]).flatMap((name) =>
    expected[name]
      .filter((value) => !seen[name].has(value))
      .map((value) => `${name} "${value}": add a frame with it to fixtures/${VARIANTS}`),
  );
}

function parseAll(fixture: RawFixture, file: string) {
  const server = fixture.server.map((frame, index) => {
    const parsed = ChatLaneServerFrameSchemaZ.safeParse(frame);
    if (!parsed.success) {
      throw new Error(`${file}: server frame ${index} does not parse: ${parsed.error.message}`);
    }
    return parsed.data;
  });
  const client = fixture.client.map((frame, index) => {
    const parsed = ChatLaneClientFrameSchemaZ.safeParse(frame);
    if (!parsed.success) {
      throw new Error(`${file}: client frame ${index} does not parse: ${parsed.error.message}`);
    }
    return parsed.data;
  });
  return { server, client };
}

describe("chat lane fixtures (#894)", () => {
  it("parses every frame of the recorded file with the contract", () => {
    const { server, client } = parseAll(rawRecorded(), RECORDED);
    expect(server.length).toBeGreaterThan(0);
    expect(client.length).toBeGreaterThan(0);
  });

  it("parses every frame of the variants file with the contract", () => {
    const { server, client } = parseAll(rawVariants(), VARIANTS);
    expect(server.length).toBeGreaterThan(0);
    expect(client.length).toBeGreaterThan(0);
  });

  it("names every variant of every set when no frame holds any", () => {
    const all = Object.values(expected).reduce((total, values) => total + values.length, 0);
    const missing = missingVariants([], []);
    expect(missing).toHaveLength(all);
    expect(missing).toContain(`tool kind "move": add a frame with it to fixtures/${VARIANTS}`);
  });

  it("reads the variants inside events, catch-ups and snapshots, and names only the missing ones", () => {
    const server = parseAll(rawVariants(), VARIANTS).server;
    const holding = (type: ChatLaneServerFrame["type"]) =>
      missingVariants(
        server.filter((frame) => frame.type === type),
        [],
      );
    const entry = (name: SetName, value: string) =>
      `${name} "${value}": add a frame with it to fixtures/${VARIANTS}`;
    const events = holding("event");
    expect(events).not.toContain(entry("item type", "plan"));
    expect(events).toContain(entry("item type", "notice"));
    expect(holding("catchup")).not.toContain(entry("item type", "notice"));
    expect(holding("snapshot")).not.toContain(entry("item type", "error"));
  });

  it("refuses a frame the contract does not allow", () => {
    expect(() => parseAll({ server: [{ type: "hello", version: 1 }], client: [] }, "x")).toThrow(
      /x: server frame 0 does not parse/u,
    );
    expect(() => parseAll({ server: [], client: [{ type: "ready", version: 1 }] }, "x")).toThrow(
      /x: client frame 0 does not parse/u,
    );
  });

  it("reads non-empty variant sets from the schemas", () => {
    for (const [name, values] of Object.entries(expected)) {
      expect(values.length, `the schemas gave no ${name}`).toBeGreaterThan(0);
    }
  });

  it("holds every variant of the contract in one of the two files", () => {
    const recorded = parseAll(rawRecorded(), RECORDED);
    const variants = parseAll(rawVariants(), VARIANTS);
    const missing = missingVariants(
      [...recorded.server, ...variants.server],
      [...recorded.client, ...variants.client],
    );
    expect(missing, `the chat lane fixtures miss:\n${missing.join("\n")}`).toEqual([]);
  });
});
