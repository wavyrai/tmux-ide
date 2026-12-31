import { expect, it } from "vitest";
import { sessionRows } from "../../test-support/session-rows.ts";
import { readSessionsOf } from "./discovery.ts";

const absent = async () => true;
const refused = async () => {
  throw Object.assign(new Error("tmux failed"), { stderr: "no server running on /tmp/s\n" });
};

it("reads every session in one call", async () => {
  let calls = 0;
  const raw = sessionRows(
    {
      name: "one",
      dir: "/a b",
      panes: [
        { id: "%1", active: false },
        { id: "%2", active: true },
      ],
    },
    { name: "two", dir: "/c", panes: [{ id: "%3", role: "lead", semanticPaneId: "pane.x" }] },
  );
  const sessions = await readSessionsOf(async () => (calls++, raw), absent);
  expect(calls).toBe(1);
  expect(sessions).toMatchObject([
    { name: "one", dir: "/a b", panes: [{ id: "%1" }, { id: "%2", role: null }] },
    { name: "two", dir: "/c", panes: [{ id: "%3", role: "lead", semanticPaneId: "pane.x" }] },
  ]);
});

it("has no sessions only when the server is gone too", async () => {
  expect(await readSessionsOf(refused, absent)).toEqual([]);
  expect(await readSessionsOf(refused, async () => false)).toBeNull();
  const late = () => Promise.reject(new Error("deadline exceeded"));
  expect(await readSessionsOf(late, absent)).toBeNull();
});
