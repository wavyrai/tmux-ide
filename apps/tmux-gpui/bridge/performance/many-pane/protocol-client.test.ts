import { test } from "node:test";
import assert from "node:assert/strict";
import { appOfferedVersions, clientOfferedVersions } from "./protocol-client.ts";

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
