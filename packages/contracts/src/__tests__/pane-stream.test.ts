import { describe, expect, it } from "vitest";
import {
  PANE_STREAM_ISSUE_PATH,
  PANE_STREAM_MAX_HELD_DELTAS,
  PANE_STREAM_MAX_INPUT_TEXT_CHARS,
  PANE_STREAM_MAX_LAYOUT_PANES,
  PANE_STREAM_MAX_OUTPUT_BASE64_CHARS,
  PANE_STREAM_MAX_PANES,
  PANE_STREAM_PROTOCOL_VERSION,
  PANE_STREAM_REDEEM_PATH,
  PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION,
  PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION,
  PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
  PaneStreamClientFrameSchemaZ,
  PaneStreamLayoutFrameSchemaZ,
  PANE_STREAM_BROWSER_KIND_CAPABILITY_VERSION,
  PANE_STREAM_CHAT_BADGE_CAPABILITY_VERSION,
  PaneStreamConsumedFrameSchemaZ,
  PaneStreamInputFrameSchemaZ,
  PaneStreamIssueDescriptorSchemaZ,
  PaneStreamIssueErrorSchemaZ,
  PaneStreamIssueMutationRequestSchemaZ,
  PaneStreamIssueResultSchemaZ,
  PaneStreamKeyNameSchemaZ,
  PaneStreamLeaseRequestSchemaZ,
  PaneStreamLoopbackWebSocketUrlSchemaZ,
  PaneStreamRedeemFrameSchemaZ,
  PaneStreamRedemptionTicketSchemaZ,
  PaneStreamSeedBatchFrameSchemaZ,
  PaneStreamServerFrameSchemaZ,
  PaneStreamTopologyFrameSchemaZ,
  PaneStreamPaneFaultFrameSchemaZ,
  PANE_STREAM_PANE_FAULT_REASONS,
  PANE_STREAM_PANE_HELD_CLOSE_CODE,
  paneHeldCloseReason,
  readPaneHeldCloseReason,
} from "../pane-stream.ts";

const TICKET = `ps2_${"A".repeat(43)}`;
const REQUEST_ID = "7f0f9a7e-9be0-4b6e-a3a3-0a15c9a7e0d1";
const INSTANCE_ID = "3d3f8a52-77aa-4b3e-9a44-2f2f7b1c9d10";
const WS_URL = `ws://127.0.0.1:6070${PANE_STREAM_REDEEM_PATH}`;

function leaseRequest() {
  return {
    protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
    workspaceName: "workspace.alpha",
    panes: ["pane.editor", "pane.mirror.abc123"],
    viewerMode: "read-only" as const,
  };
}

function descriptor() {
  return {
    protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
    webSocketUrl: WS_URL,
    subprotocol: PANE_STREAM_WEBSOCKET_SUBPROTOCOL,
    redemptionTicket: TICKET,
    daemonInstanceId: INSTANCE_ID,
    requestId: REQUEST_ID,
    expiresAt: 90_000,
    panes: ["pane.editor"],
    effectiveViewerMode: "read-only" as const,
  };
}

describe("pane-stream lease contracts", () => {
  it("publishes one shared issue and redemption endpoint authority", () => {
    expect(PANE_STREAM_ISSUE_PATH).toBe("/api/v2/terminal/pane-streams/issue");
    expect(PANE_STREAM_REDEEM_PATH).toBe("/v2/terminal/pane-streams/redeem");
    expect(PANE_STREAM_WEBSOCKET_SUBPROTOCOL).toBe("tmux-ide-pane-stream.v2");
  });

  it("accepts a viewport-free enumerated pane set", () => {
    const parsed = PaneStreamLeaseRequestSchemaZ.parse(leaseRequest());
    expect(parsed.panes).toHaveLength(2);
  });

  it("carries a 16-number delivery offer in an issue request", () => {
    const protocolVersions = [1, ...Array.from({ length: 15 }, (_, index) => 101 + index)];
    expect(
      PaneStreamLeaseRequestSchemaZ.parse({
        ...leaseRequest(),
        terminalDelivery: {
          protocolVersions,
          encodings: ["semantic-compact-v1"],
          richPlacements: true,
        },
      }).terminalDelivery?.protocolVersions,
    ).toEqual(protocolVersions);
  });

  it("takes an optional window for a stream of one window (#806)", () => {
    expect(
      PaneStreamLeaseRequestSchemaZ.parse({
        ...leaseRequest(),
        semanticWindowId: "window.mirror.w1",
      }).semanticWindowId,
    ).toBe("window.mirror.w1");
    expect(PaneStreamLeaseRequestSchemaZ.parse(leaseRequest()).semanticWindowId).toBeUndefined();
    expect(
      PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), semanticWindowId: "" }).success,
    ).toBe(false);
  });

  it("takes a person's retry only as true (#872)", () => {
    expect(
      PaneStreamLeaseRequestSchemaZ.parse({ ...leaseRequest(), retryAskedByPerson: true })
        .retryAskedByPerson,
    ).toBe(true);
    expect(PaneStreamLeaseRequestSchemaZ.parse(leaseRequest()).retryAskedByPerson).toBeUndefined();
    for (const value of [false, "true", 1, null])
      expect(
        PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), retryAskedByPerson: value })
          .success,
      ).toBe(false);
  });

  it("takes visible and warm panes only with capability 126 (#975)", () => {
    const delivery = (protocolVersions: number[]) => ({
      ...leaseRequest(),
      terminalDelivery: {
        protocolVersions,
        encodings: ["semantic-binary-v1"],
        richPlacements: false,
      },
    });
    const manyPane = { visible: ["pane.editor"], warm: ["pane.shell"] };
    expect(
      PaneStreamLeaseRequestSchemaZ.parse({ ...delivery([1, 126]), manyPane }).manyPane,
    ).toEqual(manyPane);
    expect(PaneStreamLeaseRequestSchemaZ.safeParse({ ...delivery([1]), manyPane }).success).toBe(
      false,
    );
    expect(PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), manyPane }).success).toBe(
      false,
    );
    for (const bad of [
      { warm: ["a", "b", "c", "d", "e"] },
      { visible: ["pane.editor"], warm: ["pane.editor"] },
      { warm: ["pane.shell", "pane.shell"] },
    ])
      expect(
        PaneStreamLeaseRequestSchemaZ.safeParse({ ...delivery([1, 126]), manyPane: bad }).success,
      ).toBe(false);
  });

  it("carries resume cursors under capability 126, bounded and one per pane (#978)", () => {
    const request = (resume: unknown) => ({
      ...leaseRequest(),
      terminalDelivery: {
        protocolVersions: [1, 126],
        encodings: ["semantic-binary-v1"],
        richPlacements: false,
      },
      manyPane: { warm: [], resume },
    });
    const cursor = (pane: string) => ({
      pane,
      deliveryNonce: "00000000-0000-4000-8000-000000000001",
      incarnation: "owner-1",
      revision: 7,
      hash: "0123456789abcdef",
    });
    const resume = [cursor("pane.editor"), cursor("pane.shell")];
    expect(PaneStreamLeaseRequestSchemaZ.parse(request(resume)).manyPane?.resume).toEqual(resume);
    const many = Array.from({ length: PANE_STREAM_MAX_PANES }, (_, index) =>
      cursor(`pane.p${index}`),
    );
    expect(PaneStreamLeaseRequestSchemaZ.safeParse(request(many)).success).toBe(true);
    for (const bad of [
      [...many, cursor("pane.extra")],
      [cursor("pane.editor"), cursor("pane.editor")],
      [{ ...cursor("pane.editor"), deliveryNonce: "not-a-uuid" }],
      [{ ...cursor("pane.editor"), incarnation: "" }],
      [{ ...cursor("pane.editor"), revision: -1 }],
      [{ ...cursor("pane.editor"), hash: "0123456789ABCDEF" }],
      [{ ...cursor("pane.editor"), extra: 1 }],
    ])
      expect(PaneStreamLeaseRequestSchemaZ.safeParse(request(bad)).success).toBe(false);
  });

  it("says resumed on a ready frame only as a revision and hash (#978)", () => {
    const ready = {
      type: "terminal-delivery-ready",
      pane: "pane.editor",
      negotiation: { accepted: false, reason: "encoding-mismatch" },
    };
    const resumed = { revision: 7, hash: "0123456789abcdef" };
    expect(PaneStreamServerFrameSchemaZ.parse(ready)).toEqual(ready);
    expect(PaneStreamServerFrameSchemaZ.parse({ ...ready, resumed })).toEqual({
      ...ready,
      resumed,
    });
    for (const bad of [
      { revision: -1, hash: resumed.hash },
      { revision: 7, hash: "xyz" },
      { ...resumed, extra: 1 },
    ])
      expect(PaneStreamServerFrameSchemaZ.safeParse({ ...ready, resumed: bad }).success).toBe(
        false,
      );
  });

  it("rejects a viewport — mirror streams do not size the source", () => {
    expect(
      PaneStreamLeaseRequestSchemaZ.safeParse({
        ...leaseRequest(),
        viewport: { cols: 80, rows: 24 },
      }).success,
    ).toBe(false);
  });

  it("bounds and deduplicates the pane set", () => {
    expect(PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), panes: [] }).success).toBe(
      false,
    );
    expect(
      PaneStreamLeaseRequestSchemaZ.safeParse({
        ...leaseRequest(),
        panes: ["pane.editor", "pane.editor"],
      }).success,
    ).toBe(false);
    const tooMany = Array.from({ length: PANE_STREAM_MAX_PANES + 1 }, (_, i) => `pane.p${i}`);
    expect(
      PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), panes: tooMany }).success,
    ).toBe(false);
  });

  it("rejects runtime tmux addresses and reserved identities as pane ids", () => {
    for (const pane of ["%5", "@3", "$1", "terminal.discovered.x", "__proto__", "pane:colon"]) {
      expect(
        PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), panes: [pane] }).success,
      ).toBe(false);
    }
  });

  it("rejects renderer-supplied execution, runtime-target, and credential fields", () => {
    for (const forbidden of [
      { command: "sh -c whoami" },
      { cwd: "/tmp" },
      { paneId: "%7" },
      { tmuxTarget: "owner:@9" },
      { authToken: "secret" },
      { sessionName: "victim" },
    ]) {
      expect(
        PaneStreamLeaseRequestSchemaZ.safeParse({ ...leaseRequest(), ...forbidden }).success,
      ).toBe(false);
    }
  });

  it("accepts only ps1 tickets", () => {
    expect(PaneStreamRedemptionTicketSchemaZ.safeParse(TICKET).success).toBe(true);
    for (const invalid of [`ta1_${"A".repeat(43)}`, `ps2_${"A".repeat(42)}`, "ps2_", "ps1"]) {
      expect(PaneStreamRedemptionTicketSchemaZ.safeParse(invalid).success).toBe(false);
    }
  });

  it("pins the WebSocket URL to the canonical loopback redemption endpoint", () => {
    expect(PaneStreamLoopbackWebSocketUrlSchemaZ.safeParse(WS_URL).success).toBe(true);
    for (const invalid of [
      `wss://127.0.0.1:6070${PANE_STREAM_REDEEM_PATH}`,
      `ws://example.com:6070${PANE_STREAM_REDEEM_PATH}`,
      "ws://127.0.0.1:6070/v1/terminal/attachments/redeem",
      `ws://user:pw@127.0.0.1:6070${PANE_STREAM_REDEEM_PATH}`,
      `ws://127.0.0.1:6070${PANE_STREAM_REDEEM_PATH}?token=x`,
    ]) {
      expect(PaneStreamLoopbackWebSocketUrlSchemaZ.safeParse(invalid).success).toBe(false);
    }
  });

  it("validates the issue descriptor strictly", () => {
    expect(PaneStreamIssueDescriptorSchemaZ.parse(descriptor()).panes).toEqual(["pane.editor"]);
    expect(
      PaneStreamIssueDescriptorSchemaZ.safeParse({ ...descriptor(), ownerToken: "x" }).success,
    ).toBe(false);
    expect(
      PaneStreamIssueDescriptorSchemaZ.safeParse({
        ...descriptor(),
        redemptionTicket: `ta1_${"A".repeat(43)}`,
      }).success,
    ).toBe(false);
  });

  it("preserves effective copy key modes and leaves older observations unknown", () => {
    const layout = {
      type: "layout",
      semanticWindowId: "window.one",
      windowName: "main",
      currentWindow: true,
      cols: 80,
      rows: 24,
      zoomed: false,
      paneBorderStatus: "off",
      panes: [{ pane: "pane.one", left: 0, top: 0, width: 80, height: 24, active: true }],
    };
    for (const modeKeys of ["emacs", "vi", undefined]) {
      expect(PaneStreamServerFrameSchemaZ.parse({ ...layout, modeKeys })).toMatchObject({
        modeKeys,
      });
    }
    expect(PaneStreamServerFrameSchemaZ.safeParse({ ...layout, modeKeys: "unknown" }).success).toBe(
      false,
    );
  });

  it("requires layout authority snapshots to be complete and bijective", () => {
    const layout = (window: string | null, pane: string | null, currentWindow: boolean) => ({
      type: "layout" as const,
      semanticWindowId: window,
      windowName: "work",
      currentWindow,
      cols: 80,
      rows: 24,
      zoomed: false,
      paneBorderStatus: "off" as const,
      panes: [{ pane, left: 0, top: 0, width: 80, height: 24, active: true }],
    });
    const snapshot = {
      type: "layout-snapshot" as const,
      topologyEpoch: 1,
      layouts: [layout("window.one", "pane.editor", true)],
      windowLinks: {
        liveSessionId: `live-session.${"a".repeat(20)}`,
        linkRevision: 1,
        activeLinkId: `window-link.${"a".repeat(32)}`,
        links: [
          {
            linkId: `window-link.${"a".repeat(32)}`,
            semanticWindowId: "window.one",
            displayIndex: 0,
          },
        ],
      },
    };
    expect(PaneStreamServerFrameSchemaZ.safeParse(snapshot).success).toBe(true);
    for (const layouts of [
      [layout(null, "pane.editor", true)],
      [layout("window.one", null, true)],
      [layout("window.one", "pane.editor", false)],
      [layout("window.one", "pane.editor", true), layout("window.two", "pane.two", true)],
      [layout("window.one", "pane.editor", true), layout("window.one", "pane.two", false)],
      [layout("window.one", "pane.editor", true), layout("window.two", "pane.editor", false)],
    ]) {
      expect(PaneStreamServerFrameSchemaZ.safeParse({ ...snapshot, layouts }).success).toBe(false);
    }
  });

  it("redacts credential material from renderer-facing error reasons", () => {
    for (const reason of [
      `The redemptionTicket was ${TICKET}`,
      "Authorization: Bearer abc",
      "owner-token mismatch",
    ]) {
      expect(
        PaneStreamIssueErrorSchemaZ.safeParse({
          code: "attachment-unavailable",
          reason,
          retryable: false,
        }).success,
      ).toBe(false);
    }
    expect(
      PaneStreamIssueResultSchemaZ.safeParse({
        status: "error",
        error: {
          code: "pane-not-found",
          reason: "The requested pane is unavailable.",
          retryable: false,
        },
      }).success,
    ).toBe(true);
  });

  it("binds the private issue mutation envelope to daemon identity", () => {
    expect(
      PaneStreamIssueMutationRequestSchemaZ.safeParse({
        requestId: REQUEST_ID,
        expectedDaemonInstanceId: INSTANCE_ID,
        stream: leaseRequest(),
      }).success,
    ).toBe(true);
    expect(
      PaneStreamIssueMutationRequestSchemaZ.safeParse({
        requestId: REQUEST_ID,
        stream: leaseRequest(),
      }).success,
    ).toBe(false);
  });
});

describe("pane-stream client frames", () => {
  it("validates the redemption frame strictly", () => {
    const frame = {
      type: "redeem",
      protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
      ticket: TICKET,
      requestId: REQUEST_ID,
      daemonInstanceId: "daemon-instance-1",
    };
    expect(PaneStreamRedeemFrameSchemaZ.safeParse(frame).success).toBe(true);
    expect(PaneStreamRedeemFrameSchemaZ.safeParse({ ...frame, deliveryAcks: true }).success).toBe(
      true,
    );
    expect(PaneStreamRedeemFrameSchemaZ.safeParse({ ...frame, extra: 1 }).success).toBe(false);
    expect(
      PaneStreamRedeemFrameSchemaZ.safeParse({ ...frame, ticket: `ta1_${"A".repeat(43)}` }).success,
    ).toBe(false);
  });

  it("accepts tmux named keys and rejects command-injection shapes", () => {
    for (const key of ["Enter", "Escape", "C-c", "M-x", "C-M-a", "F12", "Up", "BSpace", "a", "5"]) {
      expect(PaneStreamKeyNameSchemaZ.safeParse(key).success).toBe(true);
    }
    for (const key of [
      "; kill-server",
      "Enter Enter",
      "$(reboot)",
      "'Enter'",
      "C-",
      "F13",
      "Enter;",
      "\u0000",
      "",
    ]) {
      expect(PaneStreamKeyNameSchemaZ.safeParse(key).success).toBe(false);
    }
  });

  it("bounds input text and sequence", () => {
    const base = { type: "input", kind: "text", pane: "pane.editor", seq: 1 };
    expect(PaneStreamInputFrameSchemaZ.safeParse({ ...base, data: "echo hi" }).success).toBe(true);
    expect(
      PaneStreamInputFrameSchemaZ.safeParse({
        ...base,
        data: "x".repeat(PANE_STREAM_MAX_INPUT_TEXT_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(PaneStreamInputFrameSchemaZ.safeParse({ ...base, data: "a\0b" }).success).toBe(false);
    expect(PaneStreamInputFrameSchemaZ.safeParse({ ...base, seq: 0, data: "x" }).success).toBe(
      false,
    );
    expect(PaneStreamInputFrameSchemaZ.safeParse({ ...base, pane: "%5", data: "x" }).success).toBe(
      false,
    );
  });

  it("carries a history request from the client (capability 122)", () => {
    const request = {
      type: "terminal.delivery.history-request",
      workspaceName: "workspace",
      semanticPaneId: "pane.editor",
      generation: "00000000-0000-4000-8000-000000000001",
      incarnation: "incarnation:1",
      deliveryNonce: "00000000-0000-4000-8000-000000000002",
      canonicalRevision: 4,
      unloadedRows: 1800,
      maxRows: 500,
    };
    expect(
      PaneStreamClientFrameSchemaZ.parse({ type: "terminal-delivery-history-request", request }),
    ).toEqual({ type: "terminal-delivery-history-request", request });
    expect(
      PaneStreamClientFrameSchemaZ.safeParse({
        type: "terminal-delivery-history-request",
        request: { ...request, maxRows: 2001 },
      }).success,
    ).toBe(false);
  });

  it("carries a browser kind on a layout pane only as native, plain or null (capability 123)", () => {
    expect(PANE_STREAM_BROWSER_KIND_CAPABILITY_VERSION).toBe(123);
    const layout = (browserKind?: unknown) => ({
      type: "layout",
      semanticWindowId: "window.one",
      windowName: "main",
      currentWindow: true,
      cols: 80,
      rows: 24,
      zoomed: false,
      panes: [
        {
          pane: "pane.editor",
          ...(browserKind === undefined ? {} : { browserKind }),
          left: 0,
          top: 0,
          width: 80,
          height: 24,
          active: true,
        },
      ],
    });
    for (const kind of ["native", "plain", null, undefined])
      expect(PaneStreamLayoutFrameSchemaZ.safeParse(layout(kind)).success).toBe(true);
    expect(PaneStreamLayoutFrameSchemaZ.safeParse(layout("electron")).success).toBe(false);
  });

  it("carries a chat badge on a layout pane only as a chat id and a contract harness (capability 125)", () => {
    expect(PANE_STREAM_CHAT_BADGE_CAPABILITY_VERSION).toBe(125);
    const layout = (chat?: unknown) => ({
      type: "layout",
      semanticWindowId: "window.one",
      windowName: "main",
      currentWindow: true,
      cols: 80,
      rows: 24,
      zoomed: false,
      panes: [
        {
          pane: "pane.editor",
          ...(chat === undefined ? {} : { chat }),
          left: 0,
          top: 0,
          width: 80,
          height: 24,
          active: true,
        },
      ],
    });
    for (const chat of [
      { chatId: "chat_abc", harness: "claude-code" },
      { chatId: "chat_abc", harness: "custom" },
      null,
      undefined,
    ])
      expect(PaneStreamLayoutFrameSchemaZ.safeParse(layout(chat)).success, String(chat)).toBe(true);
    for (const chat of [
      { chatId: "chat_abc", harness: "codex" },
      { chatId: "/tmp/chat_abc", harness: "custom" },
      { chatId: "chat_abc" },
      { chatId: "chat_abc", harness: "custom", pid: 4242 },
      "chat_abc",
    ])
      expect(
        PaneStreamLayoutFrameSchemaZ.safeParse(layout(chat)).success,
        JSON.stringify(chat),
      ).toBe(false);
  });

  it("validates consumed frames and the client union", () => {
    expect(
      PaneStreamConsumedFrameSchemaZ.safeParse({ type: "consumed", pane: "pane.editor", seq: 4 })
        .success,
    ).toBe(true);
    expect(
      PaneStreamClientFrameSchemaZ.safeParse({ type: "consumed", pane: "pane.editor", seq: 0 })
        .success,
    ).toBe(false);
    expect(PaneStreamClientFrameSchemaZ.safeParse({ type: "resize", cols: 80 }).success).toBe(
      false,
    );
  });
});

describe("pane-stream server frames", () => {
  it("carries the atomic seed batch as one frame", () => {
    const frame = {
      type: "seed-batch",
      pane: "pane.editor",
      seq: 1,
      reset: { cols: 120, rows: 40 },
      seed: Buffer.from("hello").toString("base64"),
      held: [Buffer.from("tail").toString("base64")],
      cursor: { x: 4, y: 0 },
    };
    expect(PaneStreamSeedBatchFrameSchemaZ.safeParse(frame).success).toBe(true);
    // Degraded path: no probe answer, no fallback size.
    expect(
      PaneStreamSeedBatchFrameSchemaZ.safeParse({ ...frame, reset: null, cursor: null }).success,
    ).toBe(true);
    expect(
      PaneStreamSeedBatchFrameSchemaZ.safeParse({
        ...frame,
        held: Array.from({ length: PANE_STREAM_MAX_HELD_DELTAS + 1 }, () => "aGk="),
      }).success,
    ).toBe(false);
  });

  it("rejects oversized and non-base64 payloads", () => {
    const output = (data: string) => ({ type: "output", pane: "pane.editor", seq: 2, data });
    expect(PaneStreamServerFrameSchemaZ.safeParse(output("aGVsbG8=")).success).toBe(true);
    expect(PaneStreamServerFrameSchemaZ.safeParse(output("not base64!")).success).toBe(false);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse(
        output("A".repeat(PANE_STREAM_MAX_OUTPUT_BASE64_CHARS + 4)),
      ).success,
    ).toBe(false);
  });

  it("speaks semantic identity only — runtime addresses cannot parse", () => {
    for (const pane of ["%5", "@3", "$1", "/tmp/pane"]) {
      expect(
        PaneStreamServerFrameSchemaZ.safeParse({ type: "output", pane, seq: 1, data: "aGk=" })
          .success,
      ).toBe(false);
      expect(
        PaneStreamServerFrameSchemaZ.safeParse({
          type: "flow",
          pane,
          seq: 1,
          state: "paused",
          reason: "backpressure",
        }).success,
      ).toBe(false);
    }
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        type: "layout",
        semanticWindowId: "@4",
        windowName: null,
        currentWindow: true,
        cols: 200,
        rows: 50,
        zoomed: false,
        panes: [],
      }).success,
    ).toBe(false);
  });

  it("bounds layout frames", () => {
    const layout = {
      type: "layout",
      semanticWindowId: "window.mirror.abc123",
      windowName: "editors",
      currentWindow: true,
      cols: 200,
      rows: 50,
      zoomed: false,
      panes: [
        {
          pane: "pane.editor",
          displayName: "macmon",
          displayNameSource: "process",
          left: 0,
          top: 0,
          width: 100,
          height: 50,
          active: true,
        },
        { pane: null, left: 100, top: 0, width: 100, height: 50, active: false },
      ],
    };
    expect(PaneStreamServerFrameSchemaZ.safeParse(layout).success).toBe(true);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        ...layout,
        panes: [{ ...layout.panes[0], displayNameSource: "guessed" }],
      }).success,
    ).toBe(false);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        ...layout,
        panes: [{ ...layout.panes[0], displayName: "bad\nname" }],
      }).success,
    ).toBe(false);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        ...layout,
        panes: Array.from({ length: PANE_STREAM_MAX_LAYOUT_PANES + 1 }, () => layout.panes[0]),
      }).success,
    ).toBe(false);
    expect(PaneStreamServerFrameSchemaZ.safeParse({ ...layout, windowName: "a\nb" }).success).toBe(
      false,
    );
  });

  it("validates flow, closed, input-ack, and error frames", () => {
    for (const frame of [
      { type: "flow", pane: "pane.editor", seq: 3, state: "paused", reason: "backpressure" },
      { type: "closed", pane: "pane.editor", seq: 4 },
      { type: "input-ack", pane: "pane.editor", seq: 9 },
      {
        type: "error",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        code: "ticket-expired",
        retryable: true,
      },
    ]) {
      expect(PaneStreamServerFrameSchemaZ.safeParse(frame).success).toBe(true);
    }
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        type: "flow",
        pane: "pane.editor",
        seq: 1,
        state: "gone",
        reason: "backpressure",
      }).success,
    ).toBe(false);
    expect(PaneStreamServerFrameSchemaZ.safeParse({ type: "shutdown" }).success).toBe(false);
  });

  it("audits a representative wire transcript for runtime ids and reserved keys", () => {
    const transcript = [
      {
        type: "ready",
        protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
        daemonInstanceId: "daemon-instance-1",
        requestId: REQUEST_ID,
        panes: ["pane.editor"],
        effectiveViewerMode: "interactive",
      },
      {
        type: "seed-batch",
        pane: "pane.editor",
        seq: 1,
        reset: { cols: 80, rows: 24 },
        seed: "aGVsbG8=",
        held: [],
        cursor: { x: 0, y: 0 },
      },
      { type: "output", pane: "pane.editor", seq: 2, data: "d29ybGQ=" },
    ];
    for (const frame of transcript) {
      const parsed = PaneStreamServerFrameSchemaZ.parse(frame);
      // Structural fields never carry runtime tmux addresses or paths. The
      // base64 payload fields are excluded: pane CONTENT is user bytes.
      const { ...structural } = parsed as Record<string, unknown>;
      delete structural.seed;
      delete structural.held;
      delete structural.data;
      const encoded = JSON.stringify(structural);
      expect(encoded).not.toMatch(/[%@$][0-9]/u);
      expect(encoded).not.toMatch(/\/(?:tmp|Users|home)\//u);
      expect(Object.keys(structural)).not.toContain("__proto__");
    }
  });
});

describe("window-scoped viewport frames", () => {
  const frame = {
    type: "viewport",
    seq: 1,
    cols: 120,
    rows: 40,
    authorityLease: {
      generation: INSTANCE_ID,
      session: "alpha",
      clientId: "web:test",
      authority: "geometry",
      token: REQUEST_ID,
      revision: 1,
    },
  };
  it("accepts an optional semantic window while preserving legacy session fit", () => {
    expect(PaneStreamClientFrameSchemaZ.safeParse(frame).success).toBe(true);
    expect(
      PaneStreamClientFrameSchemaZ.safeParse({ ...frame, semanticWindowId: "window.main" }).success,
    ).toBe(true);
  });
  it("rejects raw tmux addresses and non-geometry authority", () => {
    for (const semanticWindowId of ["@1", "window; kill-server", "", "terminal.discovered.one"])
      expect(PaneStreamClientFrameSchemaZ.safeParse({ ...frame, semanticWindowId }).success).toBe(
        false,
      );
    expect(
      PaneStreamClientFrameSchemaZ.safeParse({
        ...frame,
        semanticWindowId: "window.main",
        authorityLease: { ...frame.authorityLease, authority: "input" },
      }).success,
    ).toBe(false);
  });
});

describe("negotiated exact byte input", () => {
  it("preserves NUL/non-UTF8 hex and accepts exactly 1024 bytes", () => {
    for (const data of ["00ff80c3281b4d", "FF00", "ff".repeat(1024)]) {
      const frame = { type: "input", kind: "bytes", pane: "pane.editor", seq: 1, data };
      expect(PaneStreamInputFrameSchemaZ.parse(frame)).toEqual(frame);
    }
  });
  it("rejects malformed, empty or over-limit byte frames", () => {
    for (const data of ["", "0", "fff", "gg", "0xff", "\0", "ff".repeat(1025)]) {
      expect(
        PaneStreamInputFrameSchemaZ.safeParse({
          type: "input",
          kind: "bytes",
          pane: "pane.editor",
          seq: 1,
          data,
        }).success,
      ).toBe(false);
    }
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        type: "ready",
        protocolVersion: 2,
        daemonInstanceId: INSTANCE_ID,
        requestId: REQUEST_ID,
        panes: ["pane.editor"],
        effectiveViewerMode: "interactive",
        inputBytes: true,
      }).success,
    ).toBe(true);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({
        type: "ready",
        protocolVersion: 2,
        daemonInstanceId: INSTANCE_ID,
        requestId: REQUEST_ID,
        panes: ["pane.editor"],
        effectiveViewerMode: "interactive",
        inputBytes: false,
      }).success,
    ).toBe(false);
  });
});

// #723: a client that declares capability 119 keeps its stream when the
// session gains or loses a pane. Everything here is additive: without the
// capability neither side sends or accepts any of it.
describe("topology in place (capability 119)", () => {
  const ready = {
    type: "ready",
    protocolVersion: PANE_STREAM_PROTOCOL_VERSION,
    daemonInstanceId: INSTANCE_ID,
    requestId: REQUEST_ID,
    panes: ["pane.one"],
    effectiveViewerMode: "interactive",
  };
  const topology = {
    type: "topology",
    topologyEpoch: 4,
    panes: ["pane.one", "pane.three"],
    removed: ["pane.two"],
    added: ["pane.three"],
  };

  it("has its own version number, next after the reader capability", () => {
    expect(PANE_STREAM_TOPOLOGY_IN_PLACE_CAPABILITY_VERSION).toBe(119);
    // 118 and 119 in one slot of the nine-number offer.
    expect(PANE_STREAM_READER_TOPOLOGY_BUNDLE_CAPABILITY_VERSION).toBe(120);
  });

  it("is confirmed in the ready frame only as the literal true", () => {
    expect(PaneStreamServerFrameSchemaZ.safeParse(ready).success).toBe(true);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({ ...ready, topologyInPlace: true }).success,
    ).toBe(true);
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({ ...ready, topologyInPlace: false }).success,
    ).toBe(false);
  });

  it("accepts a topology frame that names the whole new pane set and its difference", () => {
    expect(PaneStreamServerFrameSchemaZ.parse(topology)).toEqual(topology);
    expect(PaneStreamTopologyFrameSchemaZ.parse({ ...topology, removed: [], added: [] })).toEqual({
      ...topology,
      removed: [],
      added: [],
    });
  });

  it.each([
    ["an empty pane set", { panes: [] }],
    ["a repeated pane", { panes: ["pane.one", "pane.one"] }],
    ["an added pane that is not in the set", { added: ["pane.four"] }],
    ["a removed pane that is still in the set", { removed: ["pane.one"] }],
    ["a pane both removed and added", { removed: ["pane.three"], added: ["pane.three"] }],
    ["a negative epoch", { topologyEpoch: -1 }],
    ["an unknown field", { reason: "split" }],
    [
      "more panes than a stream may hold",
      {
        panes: Array.from({ length: PANE_STREAM_MAX_PANES + 1 }, (_, index) => `pane.p${index}`),
        added: [],
        removed: [],
      },
    ],
  ])("rejects %s", (_name, change) => {
    expect(PaneStreamTopologyFrameSchemaZ.safeParse({ ...topology, ...change }).success).toBe(
      false,
    );
  });
});

describe("a held pane's close (#872)", () => {
  it("is 1013 with the time left and why, in a token the Mac app keeps", () => {
    expect(PANE_STREAM_PANE_HELD_CLOSE_CODE).toBe(1013);
    const reason = paneHeldCloseReason({ retryInMs: 12_000, why: "too-large" });
    expect(reason).toBe("pane-held:12000:too-large");
    expect(paneHeldCloseReason({ retryInMs: 1, why: "failed" })).toBe("pane-held:1:failed");
    // The app's close token: letters, digits and -_.: only, at most 64 bytes.
    expect(reason).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/u);
    expect(paneHeldCloseReason({ retryInMs: 30_000, why: "too-large" }).length).toBeLessThan(64);
  });

  it("states a fraction, zero or a negative time as whole milliseconds of at least 1", () => {
    expect(paneHeldCloseReason({ retryInMs: 0, why: "failed" })).toBe("pane-held:1:failed");
    expect(paneHeldCloseReason({ retryInMs: -5, why: "failed" })).toBe("pane-held:1:failed");
    expect(paneHeldCloseReason({ retryInMs: 1_499.2, why: "failed" })).toBe(
      "pane-held:1500:failed",
    );
  });

  it("is read back, and anything else is not a hold", () => {
    expect(readPaneHeldCloseReason("pane-held:12000:too-large")).toEqual({
      retryInMs: 12_000,
      why: "too-large",
    });
    expect(readPaneHeldCloseReason("pane-held:1:failed")).toEqual({ retryInMs: 1, why: "failed" });
    // A why this side does not know is a failure.
    expect(readPaneHeldCloseReason("pane-held:5:frozen")).toEqual({ retryInMs: 5, why: "failed" });
    for (const reason of [
      "stream-unavailable",
      "pane-held",
      "pane-held:",
      "pane-held::failed",
      "pane-held:0:failed",
      "pane-held:012:failed",
      "pane-held:+5:failed",
      "pane-held:5",
      "pane-held:5:",
      "pane-held:600001:failed",
      "xpane-held:5:failed",
      "pane-held:5:Failed",
      "pane-held:5:too_large",
      "pane-held:5:failed:more",
    ])
      expect(readPaneHeldCloseReason(reason), reason).toBeNull();
    expect(readPaneHeldCloseReason("pane-held:600000:failed")).toEqual({
      retryInMs: 600_000,
      why: "failed",
    });
  });
});

describe("a pane's fault (capability 126)", () => {
  const fault = { type: "pane-fault", pane: "pane.two", reason: "open-failed", retryInMs: 4000 };

  it("names the pane, why, and when the daemon tries again", () => {
    expect(PANE_STREAM_PANE_FAULT_REASONS).toEqual([
      "open-failed",
      "held",
      "backlog",
      "sink-failed",
    ]);
    expect(PaneStreamServerFrameSchemaZ.parse(fault)).toEqual(fault);
    expect(PaneStreamPaneFaultFrameSchemaZ.parse({ ...fault, retryInMs: 0 }).retryInMs).toBe(0);
  });

  it("carries a hold's why only with reason held", () => {
    expect(
      PaneStreamServerFrameSchemaZ.safeParse({ ...fault, reason: "held", why: "too-large" })
        .success,
    ).toBe(true);
    expect(PaneStreamServerFrameSchemaZ.safeParse({ ...fault, why: "failed" }).success).toBe(false);
  });

  it("refuses an unknown reason, a bad retry time, and extra fields", () => {
    for (const bad of [
      { ...fault, reason: "other" },
      { ...fault, retryInMs: -1 },
      { ...fault, retryInMs: 1.5 },
      { ...fault, retryInMs: 600_001 },
      { ...fault, pane: "" },
      { ...fault, extra: 1 },
    ])
      expect(PaneStreamServerFrameSchemaZ.safeParse(bad).success).toBe(false);
  });
});
