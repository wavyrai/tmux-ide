import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DAEMON_EVENTS_PUSH_HEADER,
  DaemonEventAgentsChangedFrameSchemaZ,
  DaemonEventFleetCatalogFrameSchemaZ,
  DaemonEventMachinesRegistryFrameSchemaZ,
  DaemonEventServerFrameSchemaZ,
} from "../daemon-events.ts";
import { TmuxServerSessionsResourceV3SchemaZ } from "../tmux-server-scope.ts";

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`../../fixtures/daemon-events-push/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
}

describe("#979 push frame fixtures", () => {
  it("names the grant header", () => {
    expect(DAEMON_EVENTS_PUSH_HEADER).toBe("x-tmux-ide-push");
  });

  it.each([
    ["fleet-catalog", DaemonEventFleetCatalogFrameSchemaZ],
    ["fleet-catalog-null", DaemonEventFleetCatalogFrameSchemaZ],
    ["agents-changed", DaemonEventAgentsChangedFrameSchemaZ],
    ["agents-changed-null", DaemonEventAgentsChangedFrameSchemaZ],
    ["machines-registry", DaemonEventMachinesRegistryFrameSchemaZ],
  ] as const)("%s parses unchanged as its frame and as a server frame", (name, schema) => {
    const frame = fixture(name);
    expect(schema.parse(frame)).toEqual(frame);
    expect(DaemonEventServerFrameSchemaZ.parse(frame)).toEqual(frame);
  });

  it("carries the null fallbacks", () => {
    expect(DaemonEventFleetCatalogFrameSchemaZ.parse(fixture("fleet-catalog-null")).catalog).toBe(
      null,
    );
    expect(
      DaemonEventAgentsChangedFrameSchemaZ.parse(fixture("agents-changed-null")).observation,
    ).toBe(null);
  });

  it("session rows are v3 rows with the favicon swapped for its digest", () => {
    const frame = DaemonEventFleetCatalogFrameSchemaZ.parse(fixture("fleet-catalog"));
    const group = frame.catalog!.sessions[0]!;
    const v3 = group.sessions.map(({ faviconDigest: _digest, ...row }) => ({
      ...row,
      favicon: null,
    }));
    expect(
      TmuxServerSessionsResourceV3SchemaZ.safeParse({
        version: 3,
        server: group.server,
        sessions: v3,
      }).success,
    ).toBe(true);
    const row = group.sessions[0]!;
    for (const digest of ["9F86D081884C7D65", "9f86d081884c7d6", "9f86d081884c7d650"])
      expect(
        DaemonEventFleetCatalogFrameSchemaZ.safeParse({
          ...frame,
          catalog: {
            ...frame.catalog,
            sessions: [{ ...group, sessions: [{ ...row, faviconDigest: digest }] }],
          },
        }).success,
      ).toBe(false);
    expect(
      DaemonEventFleetCatalogFrameSchemaZ.safeParse({
        ...frame,
        catalog: {
          ...frame.catalog,
          sessions: [{ ...group, sessions: [{ ...row, favicon: null }] }],
        },
      }).success,
    ).toBe(false);
  });

  it("machines revision is the sha256 of the registry JSON", () => {
    const frame = DaemonEventMachinesRegistryFrameSchemaZ.parse(fixture("machines-registry"));
    expect(createHash("sha256").update(JSON.stringify(frame.registry)).digest("hex")).toBe(
      frame.revision,
    );
  });

  it("rejects unknown fields on every frame", () => {
    for (const name of ["fleet-catalog", "agents-changed", "machines-registry"]) {
      const frame = fixture(name) as Record<string, unknown>;
      expect(DaemonEventServerFrameSchemaZ.safeParse({ ...frame, extra: 1 }).success).toBe(false);
    }
  });
});
