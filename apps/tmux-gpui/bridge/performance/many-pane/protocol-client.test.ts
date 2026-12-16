import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTerminalDeliveryClientState,
  type TerminalDeliveryClientState,
} from "../../../../../packages/core/src/terminal-delivery.ts";
import {
  appOfferedVersions,
  clientOfferedVersions,
  compressionAsk,
  paneStreamInflater,
  resumeCursors,
  resumedState,
} from "./protocol-client.ts";
import { PaneStreamDeflater } from "../../../../../packages/daemon/src/terminal/pane-stream/pane-stream-compression.ts";

// Expected values follow herdr-client tmux_daemon/capability.rs `issue_versions`
// for a header stream with graphics, local images and interactive input.
test("the app's offer to a 2.9.31 daemon with native surfaces", () => {
  assert.deepEqual(
    appOfferedVersions("2.9.31", true),
    [1, 101, 114, 120, 103, 104, 116, 105, 106, 123, 122, 124, 125],
  );
});

test("the app's offer without native surfaces keeps 118 and adds 119", () => {
  assert.deepEqual(
    appOfferedVersions("2.9.31", false),
    [1, 101, 114, 118, 103, 104, 105, 106, 119, 123, 122, 124, 125],
  );
});

test("older daemons get only what they know", () => {
  assert.deepEqual(
    appOfferedVersions("2.9.26", true),
    [1, 101, 114, 120, 103, 104, 116, 105, 106, 123],
  );
  assert.deepEqual(appOfferedVersions("2.9.24", true), [1, 101, 114, 118, 103, 104, 116, 105, 106]);
  assert.deepEqual(
    appOfferedVersions("2.9.29", true),
    [1, 101, 114, 120, 103, 104, 116, 105, 106, 123, 122, 124],
  );
  assert.deepEqual(
    appOfferedVersions("2.9.31-dev", true),
    [1, 101, 114, 118, 103, 104, 116, 105, 106],
  );
});

test("the client drops 116 and adds 110", () => {
  assert.deepEqual(
    clientOfferedVersions("2.9.31", true),
    [1, 101, 114, 120, 103, 104, 105, 106, 123, 122, 124, 125, 110],
  );
});

// #978: the resume cursor comes from each pane's last committed (so acknowledged) base.
const GENERATION = "6f1c2c2e-6a55-4d0e-9d55-2f6a4d8b9c01";
const NONCE = "0b9f6a8e-3c2d-4e5f-8a7b-1c2d3e4f5a6b";
const negotiated = (deliveryNonce = NONCE, generation = GENERATION) => ({
  protocolVersion: 1 as const,
  encoding: "semantic-compact-v1" as const,
  partialHistory: "tail-v1" as const,
  richPlacements: true,
  generation,
  deliveryNonce,
});
const snapshot = { grid: [] } as unknown as NonNullable<
  TerminalDeliveryClientState["canonicalSnapshot"]
>;
const based = (
  pane: string,
  fields: Partial<TerminalDeliveryClientState> = {},
  deliveryNonce = NONCE,
): TerminalDeliveryClientState =>
  Object.freeze({
    ...createTerminalDeliveryClientState(negotiated(deliveryNonce), "w", pane),
    incarnation: "inc-1",
    appliedRevision: 7,
    appliedHash: "hash-7",
    canonicalSnapshot: snapshot,
    historyUnloaded: {
      rows: 3,
      digest: "d",
    } as unknown as TerminalDeliveryClientState["historyUnloaded"],
    ...fields,
  });

test("a held base becomes the pane's cursor: nonce, incarnation, revision and hash", () => {
  assert.deepEqual(resumeCursors([["p1", based("p1")]]), [
    { pane: "p1", deliveryNonce: NONCE, incarnation: "inc-1", revision: 7, hash: "hash-7" },
  ]);
});

test("a pane with no base, or one that must reseed, sends no cursor", () => {
  const fresh = createTerminalDeliveryClientState(negotiated(), "w", "p0");
  assert.deepEqual(
    resumeCursors([
      ["p0", fresh],
      ["p1", based("p1", { failed: true })],
      ["p2", based("p2", { reseedRequired: true })],
      ["p3", based("p3", { tombstoned: true })],
      ["p4", based("p4", { appliedHash: null })],
      ["p5", based("p5", { canonicalSnapshot: null })],
      ["p6", based("p6", { appliedRevision: -1 })],
      ["p7", based("p7")],
    ]).map((cursor) => cursor.pane),
    ["p7"],
  );
});

test("at most the stream's pane limit of cursors", () => {
  const many = Array.from({ length: 30 }, (_, index) => [`p${index}`, based(`p${index}`)] as const);
  assert.equal(resumeCursors(many).length, 24);
});

test("resumed from the held base: the new stream keeps it, under the new nonce", () => {
  const held = based("p1");
  const fresh = createTerminalDeliveryClientState(
    negotiated("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"),
    "w",
    "p1",
  );
  const state = resumedState(fresh, held, { revision: 7, hash: "hash-7" });
  assert.notEqual(state, fresh);
  assert.equal(state.negotiated.deliveryNonce, "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d");
  assert.equal(state.incarnation, "inc-1");
  assert.equal(state.appliedRevision, 7);
  assert.equal(state.appliedHash, "hash-7");
  assert.equal(state.canonicalSnapshot, snapshot);
  assert.equal(state.historyUnloaded, held.historyUnloaded);
});

test("no resumed, a failed or different base, or another generation, encoding or history mode: a fresh state that waits for a seed", () => {
  const held = based("p1");
  const fresh = createTerminalDeliveryClientState(negotiated(), "w", "p1");
  assert.equal(resumedState(fresh, held, null), fresh);
  assert.equal(resumedState(fresh, undefined, { revision: 7, hash: "hash-7" }), fresh);
  assert.equal(resumedState(fresh, held, { revision: 8, hash: "hash-7" }), fresh);
  assert.equal(resumedState(fresh, held, { revision: 7, hash: "other" }), fresh);
  assert.equal(
    resumedState(fresh, based("p1", { failed: true }), { revision: 7, hash: "hash-7" }),
    fresh,
  );
  const binary = createTerminalDeliveryClientState(
    { ...negotiated(), encoding: "semantic-binary-v1" },
    "w",
    "p1",
  );
  assert.equal(resumedState(binary, held, { revision: 7, hash: "hash-7" }), binary);
  const otherGeneration = createTerminalDeliveryClientState(
    negotiated(NONCE, "1d2c3b4a-5f6e-4d7c-8b9a-0f1e2d3c4b5a"),
    "w",
    "p1",
  );
  assert.equal(
    resumedState(otherGeneration, held, { revision: 7, hash: "hash-7" }),
    otherGeneration,
  );
  const fullHistory = createTerminalDeliveryClientState(
    { ...negotiated(), partialHistory: undefined },
    "w",
    "p1",
  );
  assert.equal(resumedState(fullHistory, held, { revision: 7, hash: "hash-7" }), fullHistory);
});

// #991: the SSH route's client reads back what the daemon's encoder wrote,
// past the encoder's window and around a stored graphics blob.
test("the inflater reads every message the daemon's encoder compressed", () => {
  const deflater = new PaneStreamDeflater();
  const inflate = paneStreamInflater();
  for (let seq = 0; seq < 120; seq += 1) {
    const text = JSON.stringify({ type: "terminal-delivery-envelope", pane: "%1", seq });
    assert.deepEqual(inflate(deflater.encode(text, false)), {
      binary: false,
      payload: Buffer.from(text),
    });
    const chunk = Buffer.from(`TDC1${"x".repeat(200 + (seq % 50))}${seq}`);
    assert.deepEqual(inflate(deflater.encode(chunk, true)), { binary: true, payload: chunk });
    if (seq % 40 === 0) {
      const blob = Buffer.concat([Buffer.from("TGB2"), Buffer.alloc(64, seq)]);
      assert.deepEqual(inflate(deflater.encode(blob, true)), { binary: true, payload: blob });
    }
  }
});

test("only the SSH route asks for compression", () => {
  assert.deepEqual(compressionAsk({}), {});
  assert.deepEqual(compressionAsk({ remoteSocketOrigin: "ws://127.0.0.1:4111" }), {
    "x-tmux-ide-compression": "deflate-v1",
  });
});
