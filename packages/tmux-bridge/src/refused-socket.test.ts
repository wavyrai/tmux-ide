import { expect, it } from "bun:test";
import { asyncRefusalProbe } from "./refused-socket.ts";

it("knows no folder of a process that lsof can't tell about", async () => {
  // Higher than any process number, so lsof fails.
  expect(await asyncRefusalProbe.folderOf(99_999_999)).toBeNull();
});

it.if(process.platform === "darwin")("knows the folder that a process works in", async () => {
  expect(await asyncRefusalProbe.folderOf(process.pid)).toBe(process.cwd());
});
