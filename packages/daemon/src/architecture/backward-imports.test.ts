import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  backwardImports,
  folderImports,
  listProblems,
  sourceFiles,
  readFrom,
  ROOT_FOLDER,
} from "../../test-support/folder-imports.ts";

/**
 * The folders of the daemon package, from low to high. A file may import from its
 * own folder and from lower ones. The other way is backward: it ties two folders
 * together, so that neither can be read, tested or moved alone.
 *
 * The backward imports that there are stand in backward-imports.txt. That list
 * may only get shorter: a new one fails here, and so does a line that is gone.
 *
 * The core (terminal, command-center, lib, server) stays below the interface
 * (widgets, tui). The aim is that only the core touches tmux; a few files of the
 * interface still start it themselves.
 */
const FOLDERS = [
  "schemas", // Shapes of configuration and messages. They need nothing else.
  "lib", // What every other folder uses: settings, workspaces, tmux servers.
  "terminal", // Panes as streams and pictures, built on the servers in lib.
  "plugins", // Runs plugins. The HTTP API offers them, so the API is above.
  "command-center", // The HTTP API: routes and actions over everything below.
  "chat", // Conversations with agents. They use panes and the API's parts.
  "server", // WebSocket routes. They open terminals and chats for a client.
  "widgets", // Panels in a pane. The interface opens them.
  "tui", // The terminal interface and the status line, on top of the core.
  "ui", // Tests of the shared screen parts. They take from tui; nothing here needs them.
  ROOT_FOLDER, // Mostly the commands, which start all of the above. Also types.ts and canonical.ts.
  "control", // The local socket for agents. It runs commands and reads the fleet.
  "tmux-upgrade", // One command that uses other commands, such as restore.
];

const SOURCE = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const LIST = fileURLToPath(new URL("./backward-imports.txt", import.meta.url));

describe("imports between the daemon's folders", () => {
  // It parses every file, and a busy CI machine can take several times longer.
  it("go down, apart from the ones on the list", { timeout: 60_000 }, () => {
    const listed = readFileSync(LIST, "utf8").split("\n").filter(Boolean);
    const actual = backwardImports(folderImports(sourceFiles(SOURCE), readFrom(SOURCE)), FOLDERS);
    expect(listProblems(listed, actual).join("\n")).toBe("");
  });
});

describe("the check itself", () => {
  const scan = (sources: Record<string, string>) =>
    backwardImports(
      folderImports(Object.keys(sources), (file) => sources[file]!),
      ["low", "high", ROOT_FOLDER],
    );

  it.each([
    ["a static import", `import { a } from "../high/a.ts";`],
    ["an import over several lines", `import {\n  a,\n} from "../high/a.ts";`],
    ["a type", `import type { A } from "../high/a.ts";`],
    ["a type in place", `type A = import("../high/a.ts").A;`],
    ["a dynamic import", `const load = () => import("../high/a.ts");`],
    ["a re-export", `export * from "../high/a.ts";`],
    ["an import for its effect", `import "../high/a.ts";`],
    ["no extension", `import { a } from "../high/a";`],
    [".js for .ts", `import { a } from "../high/a.js";`],
    ["a template without variables", "const load = () => import(`../high/a.ts`);"],
    [
      "a require",
      `import { createRequire } from "node:module";\nconst a = require("../high/a.ts");`,
    ],
    ["an import by require", `import a = require("../high/a.ts");`],
    ["an import of what require finds", `await import(require.resolve("../high/a.ts"));`],
    ["a reference path", `/// <reference path="../high/a.ts" />`],
    ["an import after a backtick in a regex", "const tick = /`/u;\nvoid import('../high/a.ts');"],
    ["a path that leaves the source folder and comes back", `import "../../src/high/a.ts";`],
    [
      "the same from the top of the repository",
      `import "../../../../packages/daemon/src/high/a.ts";`,
    ],
  ])("sees %s", (_, source) => {
    expect(scan({ "low/b.ts": source, "high/a.ts": "" })).toEqual(["low/b.ts -> high/a.ts"]);
  });

  it.each(["mjs", "mts", "json"])("sees a .%s file", (ending) => {
    const files = { "low/b.ts": `import a from "../high/a.${ending}";`, [`high/a.${ending}`]: "" };
    expect(scan(files)).toEqual([`low/b.ts -> high/a.${ending}`]);
  });

  it("sees an import after a backtick in the text of a component", () => {
    const source = "const a = <text>a ` b</text>;\nvoid import('../high/a.ts');";
    expect(scan({ "low/b.tsx": source, "high/a.ts": "" })).toEqual(["low/b.tsx -> high/a.ts"]);
  });

  it("takes the files at the top for a folder, and an index file for its folder", () => {
    expect(
      scan({
        "low/b.ts": `import "../top.ts"; import "../high";`,
        "high/index.ts": "",
        "top.ts": "",
      }),
    ).toEqual(["low/b.ts -> high/index.ts", "low/b.ts -> top.ts"]);
  });

  it("leaves out imports that go down, stay in the folder or are only text", () => {
    expect(
      scan({
        "high/a.ts": `import "../low/b.ts"; import "./c.ts";`,
        "high/c.ts": `import "node:fs"; import data from "./data.json"; import "../../outside.ts";`,
        "low/b.ts": `// import "../high/a.ts";\nconst text = 'import "../high/a.ts"';`,
      }),
    ).toEqual([]);
  });

  it("stops at an import it can't follow and at a folder without a place", () => {
    expect(() => scan({ "low/b.ts": `import "../high/gone.ts";` })).toThrow(
      "low/b.ts imports ../high/gone.ts",
    );
    expect(() => scan({ "low/b.ts": `import "@tmux-ide/daemon/contract";` })).toThrow(
      "low/b.ts imports @tmux-ide/daemon/contract. Use the path of the file instead.",
    );
    expect(() => scan({ "low/b.ts": "void import(name);" })).toThrow(
      "low/b.ts has an import() of something other than a fixed text",
    );
    expect(() => scan({ "new/a.ts": `import "../low/b.ts";`, "low/b.ts": "" })).toThrow(
      "new/ has no place in FOLDERS yet",
    );
  });

  it("says what to do about a new import, one that is gone and a line in the wrong place", () => {
    const [a, b, c] = ["low/a.ts -> high/a.ts", "low/b.ts -> high/b.ts", "low/c.ts -> high/c.ts"];
    expect(listProblems([a, b], [a, b])).toEqual([]);
    const [added, gone, ...rest] = listProblems([a, b], [a, c]);
    expect(added).toContain(`New backward import: ${c}\n  low is lower than high.`);
    expect(gone).toBe(`Gone, so delete this line from the list: ${b}`);
    expect(rest).toEqual([]);
    expect(listProblems([b, a], [a, b])).toEqual([`Not in order, or twice in the list: ${a}`]);
    expect(listProblems([a, a], [a])).toEqual([`Not in order, or twice in the list: ${a}`]);
  });
});
