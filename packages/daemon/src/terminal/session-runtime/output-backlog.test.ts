import { describe, expect, it } from "vitest";
import {
  BACKLOG_HISTORY_SPACING_MS,
  BACKLOG_AGE_MIN_BYTES,
  BACKLOG_MAX_AGE_MS,
  BACKLOG_PANE_BYTES,
  BACKLOG_PANE_HARD_BYTES,
  BACKLOG_RETRY_MS,
  BACKLOG_SKIP_INTERVAL_MS,
  OutputBacklog,
  OutputBacklogBudget,
  type BacklogAction,
} from "./output-backlog.ts";

const MB = 1024 * 1024;
function pane(clock: { now: number }, budget = new OutputBacklogBudget(), can = true) {
  const acts: BacklogAction[] = [];
  const backlog = new OutputBacklog(
    () => clock.now,
    (action) => (acts.push(action), can),
    budget,
  );
  return { acts, backlog };
}

describe("OutputBacklog", () => {
  it("never skips output that is parsed in time, however much it is", () => {
    const clock = { now: 0 };
    const { acts, backlog } = pane(clock);
    for (let sent = 0; sent < 500; sent += 1) {
      backlog.arrived(MB);
      clock.now += BACKLOG_MAX_AGE_MS / 2;
      backlog.left(MB);
      backlog.check();
    }
    expect(acts).toEqual([]);
    expect(backlog.bytes).toBe(0);
  });

  it("never skips a small queue for its age alone", () => {
    const clock = { now: 0 };
    const { acts, backlog } = pane(clock);
    backlog.arrived(BACKLOG_AGE_MIN_BYTES);
    clock.now = 60_000;
    backlog.check();
    expect(acts).toEqual([]);
  });

  it("skips on age and on size, once per request and once per interval", () => {
    const clock = { now: 0 };
    const { acts, backlog } = pane(clock);
    backlog.arrived(2 * MB);
    clock.now += BACKLOG_MAX_AGE_MS + 1;
    backlog.check();
    backlog.check();
    expect(acts).toEqual(["skip"]);
    backlog.left(2 * MB);
    backlog.skipped();
    backlog.arrived(BACKLOG_PANE_BYTES + 1);
    expect(acts).toEqual(["skip"]);
    clock.now += BACKLOG_SKIP_INTERVAL_MS;
    backlog.check();
    expect(acts).toEqual(["skip", "skip"]);
  });

  it("asks again soon after a refusal, and pauses only past the hard limit", () => {
    const clock = { now: 0 };
    const { acts, backlog } = pane(clock);
    backlog.arrived(BACKLOG_PANE_BYTES + 1);
    backlog.refused();
    backlog.check();
    expect(acts).toEqual(["skip"]);
    clock.now += BACKLOG_RETRY_MS;
    backlog.check();
    expect(acts).toEqual(["skip", "skip"]);
    backlog.arrived(BACKLOG_PANE_HARD_BYTES);
    expect(acts).toEqual(["skip", "skip", "pause"]);
    backlog.arrived(MB);
    expect(acts).toHaveLength(3);
  });

  it("makes the largest queue skip when all of them together are too large", () => {
    const clock = { now: 0 };
    const budget = new OutputBacklogBudget(10 * MB, 100 * MB);
    const large = pane(clock, budget);
    const others = [0, 1, 2].map(() => pane(clock, budget));
    large.backlog.arrived(5 * MB);
    for (const other of others) other.backlog.arrived(2 * MB);
    expect(large.acts).toEqual(["skip"]);
    expect(others.flatMap((other) => other.acts)).toEqual([]);
    large.backlog.left(5 * MB);
    expect(budget.bytes).toBe(6 * MB);
  });

  it("pauses only the largest queue past the hard limit of all of them", () => {
    const clock = { now: 0 };
    const budget = new OutputBacklogBudget(10 * MB, 12 * MB);
    const large = pane(clock, budget, false);
    const small = pane(clock, budget, false);
    large.backlog.arrived(7 * MB);
    small.backlog.arrived(4 * MB);
    expect(large.acts).toEqual(["skip"]);
    small.backlog.arrived(MB + 1);
    expect(large.acts).toEqual(["skip", "pause"]);
    expect(small.acts).toEqual([]);
  });

  it("keeps age and size right when queued bytes leave in other pieces", () => {
    const clock = { now: 0 };
    const { backlog } = pane(clock);
    backlog.arrived(100);
    clock.now = 50;
    backlog.arrived(100);
    clock.now = 80;
    backlog.left(150);
    expect([backlog.bytes, backlog.ageMs()]).toEqual([50, 30]);
    backlog.left(500);
    expect([backlog.bytes, backlog.ageMs()]).toEqual([0, 0]);
  });
});

it("spaces the panes' reads of their whole history", () => {
  const budget = new OutputBacklogBudget();
  expect(budget.takeHistoryTurn(1_000)).toBe(true);
  expect(budget.takeHistoryTurn(1_000 + BACKLOG_HISTORY_SPACING_MS - 1)).toBe(false);
  expect(budget.takeHistoryTurn(1_000 + BACKLOG_HISTORY_SPACING_MS)).toBe(true);
});
