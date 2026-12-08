import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ACTION_USAGE } from "../../plugins/action-cli.ts";
import { LUA_USAGE, PLUGIN_USAGE } from "../../plugins/cli.ts";

// docs/content/docs/commands.mdx gives each signature of `tmux-ide --help` a
// <CommandEntry signature="…"> with a Flag | Description table (card #965).
// This test holds the page to the real help output, so a CLI change that adds
// a command or a flag fails here until the page documents it. tmux-ide.com's
// build runs the same rules (check:product-docs).

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const cliPath = join(repoRoot, "bin/cli.js");
const commandsDoc = readFileSync(join(repoRoot, "docs/content/docs/commands.mdx"), "utf8");
const cliSource = readFileSync(join(repoRoot, "bin/cli.ts"), "utf8");

const FLAG = /(?<![\w-])--?[a-zA-Z][\w-]*/gu;
const PATH_WORD = /^[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*$/u;
const DIM = "\x1b[2m";
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/gu;

/** Every command path a signature names: `servers list|sessions <id>` gives `servers list` and `servers sessions`. */
function commandPaths(signature: string): string[] {
  const path: string[][] = [];
  for (const word of signature.trim().split(/\s+/u).slice(1)) {
    if (!PATH_WORD.test(word)) break;
    path.push(word.split("|"));
  }
  return path.reduce<string[]>(
    (paths, alternatives) =>
      paths.flatMap((prefix) => alternatives.map((word) => `${prefix} ${word}`.trim())),
    [""],
  );
}

function flagsOf(text: string): Set<string> {
  return new Set(text.match(FLAG) ?? []);
}

/** The anchor the site derives from a signature (tmux-ide.com lib/command-entry.ts). */
function entryId(signature: string): string {
  const slug = signature
    .replace(/\[[^\]]*\]/gu, " ")
    .replace(/<[^>]*>/gu, " ")
    .split(/\s+/u)
    .filter((word) => word && word !== "tmux-ide" && !/^[A-Z][A-Z0-9_]*$/u.test(word))
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug ? `cmd-${slug}` : "cmd";
}

interface Entry {
  signature: string;
  id: string;
  tableFlags: Set<string>;
}

function parseEntries(mdx: string): Entry[] {
  const text = mdx.replace(/^```[\s\S]*?^```/gmu, "");
  const entries: Entry[] = [];
  for (const match of text.matchAll(
    /<CommandEntry\s+signature="([^"]+)"(?:\s+id="([^"]*)")?\s*>([\s\S]*?)<\/CommandEntry>/gu,
  )) {
    const signature = match[1] ?? "";
    const tableFlags = new Set<string>();
    for (const line of (match[3] ?? "").split("\n")) {
      const cell = /^\s*\|\s*(`[^|]*?(?:\\\|[^|]*?)*`)\s*\|/u.exec(line)?.[1];
      if (cell) for (const flag of flagsOf(cell)) tableFlags.add(flag);
    }
    entries.push({ signature, id: match[2] || entryId(signature), tableFlags });
  }
  return entries;
}

function checkCliReference(
  helpSignatures: readonly string[],
  knownCommands: ReadonlySet<string>,
  mdx: string,
): string[] {
  const failures: string[] = [];
  const entries = parseEntries(mdx);
  if (entries.length === 0) return ["commands.mdx has no <CommandEntry> entries"];

  const byPath = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const path of commandPaths(entry.signature)) {
      byPath.set(path, [...(byPath.get(path) ?? []), entry]);
    }
  }

  // A help line's flags may belong to any of its alternatives
  // (`machines ls|export|import <file> [--write]`), so they are checked
  // against all the entries that cover the line.
  for (const help of helpSignatures) {
    const covering = new Set<Entry>();
    for (const path of commandPaths(help)) {
      const entriesForPath = byPath.get(path);
      if (entriesForPath) for (const entry of entriesForPath) covering.add(entry);
      else failures.push(`no entry for \`${`tmux-ide ${path}`.trim()}\` (--help: ${help})`);
    }
    if (covering.size === 0) continue;
    const documented = new Set([...covering].flatMap((entry) => [...flagsOf(entry.signature)]));
    for (const flag of flagsOf(help)) {
      if (!documented.has(flag))
        failures.push(`--help gives ${flag} in \`${help}\`, but no entry for it names ${flag}`);
    }
  }

  const ids = new Map<string, string>();
  for (const entry of entries) {
    const signatureFlags = flagsOf(entry.signature);
    for (const flag of signatureFlags) {
      if (!entry.tableFlags.has(flag))
        failures.push(`entry \`${entry.signature}\` has no table row for ${flag}`);
    }
    for (const flag of entry.tableFlags) {
      if (!signatureFlags.has(flag))
        failures.push(
          `entry \`${entry.signature}\` has a row for ${flag}, which its signature lacks`,
        );
    }
    const command = (commandPaths(entry.signature)[0] ?? "").split(" ")[0] ?? "";
    if (command && !knownCommands.has(command))
      failures.push(
        `entry \`${entry.signature}\` names \`${command}\`, which the CLI does not know`,
      );
    const previous = ids.get(entry.id);
    if (previous !== undefined)
      failures.push(
        `entries \`${previous}\` and \`${entry.signature}\` share the anchor #${entry.id}`,
      );
    ids.set(entry.id, entry.signature);
  }
  return failures;
}

/** The usage lines of the real `tmux-ide --help`: each line's text before its dim description. */
function helpSignatures(): string[] {
  const env = { ...process.env };
  delete env.NO_COLOR;
  const result = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8", env });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout
    .split("\n")
    .map((line) => line.split(DIM)[0]?.replace(ANSI, "").replace(/\s+/gu, " ").trim() ?? "")
    .filter((line) => line === "tmux-ide" || line.startsWith("tmux-ide "));
}

function usageSignatures(usage: string): string[] {
  return usage
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("tmux-ide "))
    .map((line) => line.split(/\s{2,}/u)[0] ?? line);
}

function knownCommands(): Set<string> {
  const block = /const knownCommands = new Set\(\[([\s\S]*?)\]\)/u.exec(cliSource)?.[1] ?? "";
  return new Set([...block.matchAll(/"([a-z][a-z0-9-]*)"/gu)].map((match) => match[1] ?? ""));
}

describe("CLI reference (docs/content/docs/commands.mdx)", () => {
  const signatures = [
    ...helpSignatures(),
    ...usageSignatures(PLUGIN_USAGE),
    ...usageSignatures(LUA_USAGE),
    ...usageSignatures(ACTION_USAGE),
  ];

  it("reads the usage lines of --help", () => {
    expect(signatures.length).toBeGreaterThan(50);
    expect(signatures).toContain("tmux-ide worktree remove <branch> [--force]");
  });

  it("documents every command and flag of --help, with a table row per flag", () => {
    expect(checkCliReference(signatures, knownCommands(), commandsDoc)).toEqual([]);
  });

  it("fails when an entry, a table row or a help flag is missing", () => {
    const withoutEntry = commandsDoc.replace(
      /<CommandEntry signature="tmux-ide worktree remove[\s\S]*?<\/CommandEntry>/u,
      "",
    );
    expect(checkCliReference(signatures, knownCommands(), withoutEntry)).toContain(
      "no entry for `tmux-ide worktree remove` (--help: tmux-ide worktree remove <branch> [--force])",
    );
    const withoutRow = commandsDoc.replace(/^\| `--window` .*\n/mu, "");
    expect(checkCliReference(signatures, knownCommands(), withoutRow).join("\n")).toMatch(
      /has no table row for --window/u,
    );
    const newFlag = [...signatures, "tmux-ide worktree list [--json] [--all-repos]"];
    expect(checkCliReference(newFlag, knownCommands(), commandsDoc)).toContain(
      "--help gives --all-repos in `tmux-ide worktree list [--json] [--all-repos]`, but no entry for it names --all-repos",
    );
    const unknown = commandsDoc.replace(
      'signature="tmux-ide settings"',
      'signature="tmux-ide frobnicate"',
    );
    expect(checkCliReference(signatures, knownCommands(), unknown).join("\n")).toMatch(
      /names `frobnicate`, which the CLI does not know/u,
    );
  });
});
