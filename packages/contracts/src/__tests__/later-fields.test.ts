import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DaemonEventServerFrameSchemaZ } from "../daemon-events.ts";
import { parseIgnoringLaterFields, readIgnoringLaterFields } from "../later-fields.ts";
import { PaneStreamServerFrameSchemaZ } from "../pane-stream.ts";
import {
  TmuxServerSessionsResourceSchemaZ,
  TmuxServersResourceSchemaZ,
} from "../tmux-server-scope.ts";

const daemon = {
  protocolVersion: 4,
  productVersion: "9.0.0",
  instanceId: "12345678-1234-4234-8234-123456789abc",
  startedAt: "2026-12-28T10:00:00.000Z",
};
const scope = {
  serverId: `tmux-server.${"a".repeat(32)}`,
  generation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};

describe("fields a later daemon added (#1190)", () => {
  it("are left out at any depth, and the message sent is not changed", () => {
    const servers = { version: 1, servers: [{ ...scope, state: "online", label: "Default" }] };
    const later = { ...servers, later: 1, servers: [{ ...servers.servers[0], later: { a: 1 } }] };
    const before = structuredClone(later);
    expect(TmuxServersResourceSchemaZ.safeParse(later).success).toBe(false);
    expect(parseIgnoringLaterFields(TmuxServersResourceSchemaZ, later)).toEqual(servers);
    expect(later).toEqual(before);
  });

  it("do not excuse anything else that is wrong", () => {
    for (const wrong of [
      { version: 1, later: 1, servers: [{ ...scope, state: "from_the_future", label: "A" }] },
      { version: 2, later: 1, servers: [] },
      { version: 1, later: 1 },
      null,
      "text",
    ]) {
      expect(readIgnoringLaterFields(TmuxServersResourceSchemaZ, wrong).success).toBe(false);
      expect(() => parseIgnoringLaterFields(TmuxServersResourceSchemaZ, wrong)).toThrow();
    }
  });

  it("stay refused in what says which daemon or server this is", () => {
    const hello = { type: "hello", daemon, sessions: [] };
    const sessions = { version: 1, server: scope, sessions: [] };
    for (const [schema, now, later] of [
      [DaemonEventServerFrameSchemaZ, hello, { ...hello, daemon: { ...daemon, later: 1 } }],
      [
        TmuxServerSessionsResourceSchemaZ,
        sessions,
        { ...sessions, server: { ...scope, later: 1 } },
      ],
    ] as const) {
      const read = (value: unknown) => readIgnoringLaterFields(schema as z.ZodType, value);
      expect(read(now).error).toBeUndefined();
      expect(read({ ...now, later: 1 }).data).toEqual(read(now).data);
      expect(read(later).success).toBe(false);
    }
  });

  it("stay refused in who owns the input", () => {
    const owners = { input: "app", focus: null, geometry: null };
    const authority = {
      generation: daemon.instanceId,
      session: "alpha",
      revision: 1,
      nativeGeometryYieldUntilMs: 0,
      owners,
      clients: [],
    };
    const ready = {
      type: "ready",
      protocolVersion: 2,
      daemonInstanceId: daemon.instanceId,
      requestId: scope.generation,
      panes: ["pane.one"],
      effectiveViewerMode: "interactive",
      authority,
    };
    const read = (value: unknown) => readIgnoringLaterFields(PaneStreamServerFrameSchemaZ, value);
    expect(read(ready).error).toBeUndefined();
    expect(read({ ...ready, later: 1 }).data).toEqual(read(ready).data);
    for (const later of [
      { ...authority, later: 1 },
      { ...authority, owners: { ...owners, later: 1 } },
    ])
      expect(read({ ...ready, authority: later }).success).toBe(false);
  });

  it("are left out of the choice that knows most of the message", () => {
    const schema = z.strictObject({
      way: z.union([
        z.strictObject({ open: z.literal(true) }),
        z.strictObject({ open: z.literal(true), limited: z.literal(true) }),
      ]),
    });
    expect(
      parseIgnoringLaterFields(schema, { way: { open: true, limited: true, later: 1 } }),
    ).toEqual({ way: { open: true, limited: true } });
    expect(readIgnoringLaterFields(schema, { way: { open: false, later: 1 } }).success).toBe(false);
  });
});
