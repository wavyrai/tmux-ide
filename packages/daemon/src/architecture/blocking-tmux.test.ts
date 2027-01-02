import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { blockingTmuxUses } from "../../test-support/blocking-tmux.ts";
import { startListProblems } from "../../test-support/process-starts.ts";

/**
 * A call that waits for tmux stops the whole daemon: every other client waits
 * too (#1238). So after its start the daemon asks tmux only with calls that
 * don't block, and each place left stands in blocking-tmux.txt with the reason.
 * The list may only get shorter. A program that is started past the tmux
 * package isn't seen here: tmux-starts.txt lists those.
 */
const path = (place: string) => fileURLToPath(new URL(place, import.meta.url));
const SOURCE = path("../");
const DAEMON = {
  start: [`${SOURCE}lib/daemon-embed.ts`, "startEmbeddedDaemon"],
  bridge: path("../../../tmux-bridge/src"),
  handOn: new Set([
    "_tmuxRunner",
    "changeTmuxHere",
    "createPinnedWorkspaceTmuxRunner",
    "createServerGenerationFencedTmuxRunner",
    "listTmuxHere",
    "onSurroundingTmux",
    "onTmuxHere",
    "readTmuxHere",
  ]),
  // `tmux -V` never asks a server.
  harmless: new Set(["readTmuxVersion", "tmuxProgramVersion"]),
} as const;

it("the daemon blocks on tmux only where the list says so", { timeout: 60_000 }, () => {
  const listed = readFileSync(path("./blocking-tmux.txt"), "utf8")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));
  const actual = blockingTmuxUses(DAEMON).map((line) => line.replace(SOURCE, ""));
  const whatToDo =
    "Everybody waits while this asks tmux. Use a call that doesn't block, such as " +
    "changeTmuxAsync, or the runner of createPinnedWorkspaceTmuxAsyncRunner.";
  expect(startListProblems(listed, actual, whatToDo).join("\n")).toBe("");
});

it.each([
  [
    "a call",
    `import { readTmux } from "./b.ts"; export function start() { readTmux(); }`,
    ["start, readTmux"],
  ],
  [
    "a call that doesn't block",
    `import { askAsync } from "./b.ts"; export function start() { askAsync(); }`,
    [],
  ],
  [
    "a function that nobody uses",
    `import { readTmux } from "./b.ts"; export function start() {} export function other() { readTmux(); }`,
    [],
  ],
  [
    "a function in between",
    `import { readTmux } from "./b.ts"; export const start = () => look(); const look = () => readTmux();`,
    ["look, readTmux"],
  ],
  [
    "another name",
    `import { readTmux as ask } from "./b.ts"; export const start = () => ask();`,
    ["start, ask"],
  ],
  [
    "a type",
    `import type { readTmux } from "./b.ts"; export const start = (run: typeof readTmux) => run();`,
    [],
  ],
  [
    "a parameter with the same name",
    `import { readTmux } from "./b.ts"; export const start = (readTmux) => readTmux();`,
    [],
  ],
  [
    "an import at the time of use",
    `export async function start() { const { readTmux } = await import("./b.ts"); readTmux(); }`,
    ["start, readTmux"],
  ],
  [
    "a method",
    `import { readTmux } from "./b.ts"; export const start = () => new A(); class A { look() { readTmux(); } }`,
    ["A, readTmux"],
  ],
  [
    "who gets it",
    `import { readTmux } from "./b.ts"; export function start() { const run = readTmux; use(run); use(run); }`,
    ["start, run -> use", "start, run -> use"],
  ],
  [
    "what hands it on",
    `import { readTmux } from "./b.ts"; const make = () => readTmux; export const start = () => { const run = make(); use(run); }`,
    ["make, readTmux", "start, run -> use"],
  ],
])("is judged right: %s", (_, source, uses) => {
  const files: Record<string, string> = {
    "/a/a.ts": source.replace("./b.ts", "@tmux-ide/tmux-bridge"),
    "/b/index.ts": `export { readTmux, askAsync } from "./start.ts";`,
    "/b/start.ts": `import { execFile, execFileSync } from "node:child_process";
      const run = () => execFileSync("tmux");
      export const readTmux = () => run();
      export const askAsync = (run = () => execFile("tmux")) => run();`,
  };
  const found = blockingTmuxUses({
    start: ["/a/a.ts", "start"],
    bridge: "/b",
    handOn: new Set(["make"]),
    harmless: new Set(),
    read: (file) => files[file],
  });
  expect(found).toEqual(uses.map((use) => `/a/a.ts: ${use}`));
});
