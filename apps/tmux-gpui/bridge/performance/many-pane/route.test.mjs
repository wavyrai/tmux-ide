import assert from "node:assert/strict";
import { test } from "node:test";
import { probeManyPaneError, probeRouteError, probeStart } from "./route.mjs";

const fields = {
  daemonRecordPath: "/fleet/daemon.json",
  serverId: "s",
  generation: "g",
  liveSessionId: "l",
  workspaceName: "w",
  targetPane: "p",
  markerPrefix: "MP4r",
};

test("on the SSH route the start line has no daemon record to fall back to", () => {
  const start = probeStart({ ...fields, sshTarget: "gui-measurement-owned" });
  assert.equal(start.sshTarget, "gui-measurement-owned");
  assert.equal("daemonRecordPath" in start, false);
});

test("on the local route the start line has the record and no ssh target", () => {
  const start = probeStart({ ...fields, sshTarget: null });
  assert.equal(start.daemonRecordPath, "/fleet/daemon.json");
  assert.equal("sshTarget" in start, false);
});

test("a probe that took another route than asked, or named none, is a run error", () => {
  const ready = (route) => ({ type: "ready", panes: 4, openMs: 100, route });
  assert.equal(probeRouteError("ssh", ready("ssh")), null);
  assert.equal(probeRouteError("local", ready("local")), null);
  assert.equal(
    probeRouteError("ssh", ready("local")),
    "probe took the local route, the run asked for ssh",
  );
  assert.equal(
    probeRouteError("local", ready("ssh")),
    "probe took the ssh route, the run asked for local",
  );
  assert.match(probeRouteError("ssh", { type: "ready", panes: 4, openMs: 100 }), /named no route/);
  assert.match(probeRouteError("ssh", null), /named no route/);
});

test("a probe in the other mode than the run asked for is a run error (#1004)", () => {
  const ready = (manyPane) => ({ type: "ready", panes: 4, openMs: 100, route: "local", manyPane });
  assert.equal(probeManyPaneError(true, ready(true)), null);
  assert.equal(probeManyPaneError(false, ready(false)), null);
  assert.equal(probeManyPaneError(false, ready(undefined)), null);
  assert.match(probeManyPaneError(true, ready(false)), /no capability 126/);
  assert.match(probeManyPaneError(true, ready(undefined)), /no capability 126/);
  assert.match(probeManyPaneError(true, null), /no capability 126/);
  assert.match(probeManyPaneError(false, ready(true)), /did not ask/);
});
