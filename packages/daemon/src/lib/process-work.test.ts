import { expect, it } from "vitest";
import { workInStat } from "./process-work.ts";

it("reads the page faults and the CPU time, also after a name with spaces", () => {
  // Fields 10 to 17 of proc(5): minflt cminflt majflt cmajflt utime stime cutime cstime.
  const stat = "42 (my) sh S) S 1 42 42 34816 42 4194304 10 11 12 13 14 15 16 17 20 0 1 0 999 5";
  expect(workInStat(stat)).toBe("10 11 12 13 14 15 16 17");
});
