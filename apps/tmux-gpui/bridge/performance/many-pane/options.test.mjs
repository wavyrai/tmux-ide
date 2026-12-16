import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOptions } from "./options.mjs";

const defaults = { client: "/abs/protocol-client.ts", rate: 100 };
const parse = (...argv) => parseOptions(["--output", "/tmp/out", ...argv], defaults);

test("the route defaults to local and takes ssh", () => {
  assert.equal(parse().route, "local");
  assert.equal(parse("--route", "local").route, "local");
  assert.equal(parse("--route", "ssh").route, "ssh");
});

test("an unknown or missing route is refused", () => {
  assert.throws(() => parse("--route", "tcp"), /--route takes local or ssh/);
  assert.throws(() => parse("--route"), /--route needs a value/);
});

test("the other options keep their #974 meaning", () => {
  const quick = parse("--quick");
  assert.deepEqual(quick.panes, [4]);
  assert.equal(quick.quick, true);
  assert.deepEqual(parse().panes, [4, 12, 24]);
  assert.deepEqual(parse("--panes", "12,24", "--route", "ssh").panes, [12, 24]);
  assert.equal(parse().client, defaults.client);
  assert.equal(parse().rate, 100);
  assert.equal(parse().trace, true);
  assert.equal(parse("--no-trace").trace, false);
  assert.equal(parse("--many-pane").manyPane, true);
  assert.equal(parse("--flood-rate", "400").floodRate, 400);
  assert.throws(() => parse("--flood-rate", "50"), /above --rate/);
  assert.throws(() => parse("--panes", "8"), /4, 12 and\/or 24/);
  assert.throws(() => parse("--probe", "relative/probe"), /absolute/);
  assert.throws(() => parseOptions([], defaults), /--output/);
  assert.throws(() => parse("--bogus"), /unknown argument --bogus/);
});

test("--late-chatty is off by default and turns on alone (#994)", () => {
  assert.equal(parse().lateChatty, false);
  assert.equal(parse("--many-pane").lateChatty, false);
  const late = parse("--late-chatty", "--panes", "24", "--many-pane");
  assert.equal(late.lateChatty, true);
  assert.deepEqual(late.panes, [24]);
  assert.equal(late.manyPane, true);
});
