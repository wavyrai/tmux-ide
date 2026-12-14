import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { WorkspaceConfigV1SchemaZ } from "@tmux-ide/contracts";
import { parseNotificationPrefs } from "../../tui/chrome/notify.ts";
import { parseAppConfig } from "../app-config.ts";

// docs/content/docs/configuration-reference.mdx lists every key of
// .tmux-ide/workspace.yml and ~/.tmux-ide/config.json in Key | Type | Default |
// Description tables (card #967). This test holds the page to the real schema
// and parsers, so a new, renamed or removed key fails here until the page
// matches, and a global default that changes fails until its Default cell does.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const docsDir = join(repoRoot, "docs/content/docs");
const referencePath = join(docsDir, "configuration-reference.mdx");
const guidePath = join(docsDir, "configuration.mdx");

const TABLE_HEADER = ["Key", "Type", "Default", "Description"];
const NO_DEFAULT = "—";

/**
 * workspace.yml blocks the schema validates but this release does not read:
 * nothing launches harnesses, agents or missions, and the app ignores
 * `app.views`. The public page documents only what the release reads, so these
 * and every key inside them get no row and no mention (owner, 9 Dec 2026).
 * When code starts reading one, take it out of this list: the test then fails
 * until the page documents it.
 */
const UNREAD_WORKSPACE_KEYS = ["app", "harnesses", "agents", "missions"];

const isUnder = (path: string, root: string) =>
  path === root || path.startsWith(`${root}.`) || path.startsWith(`${root}[]`);

interface KeySet {
  /** Every key path the source names, containers included. */
  all: Set<string>;
  /** The paths with no keys below them: each needs a row. */
  leaves: Set<string>;
}

function keySet(paths: Iterable<string>): KeySet {
  const all = new Set(paths);
  const leaves = new Set(
    [...all].filter(
      (path) =>
        ![...all].some((other) => other.startsWith(`${path}.`) || other.startsWith(`${path}[]`)),
    ),
  );
  return { all, leaves };
}

type AnySchema = z.core.$ZodType;

function unwrap(schema: AnySchema): AnySchema {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { type: string; innerType?: AnySchema };
    if (
      (def.type === "optional" || def.type === "nullable" || def.type === "default") &&
      def.innerType
    ) {
      current = def.innerType;
      continue;
    }
    return current;
  }
}

/** Every key path of a Zod object schema: `terminal.rows[].panes[].title`. */
function schemaKeyPaths(schema: AnySchema): string[] {
  const paths: string[] = [];
  const walk = (node: AnySchema, prefix: string) => {
    const def = unwrap(node)._zod.def as {
      type: string;
      shape?: Record<string, AnySchema>;
      element?: AnySchema;
    };
    if (def.type === "object" && def.shape) {
      for (const [key, child] of Object.entries(def.shape)) {
        const path = `${prefix}${key}`;
        paths.push(path);
        if (prefix === "" && UNREAD_WORKSPACE_KEYS.includes(key)) continue;
        walk(child, `${path}.`);
      }
    } else if (def.type === "array" && def.element) {
      const element = unwrap(def.element)._zod.def as { type: string };
      if (element.type === "object") walk(def.element, `${prefix.slice(0, -1)}[].`);
    }
  };
  walk(schema, "");
  return paths;
}

/**
 * Every key path a parser reads. The parser runs on a stand-in whose every
 * property is another stand-in that records its path, so the paths are the
 * reads the parser really makes, including keys its TypeScript type omits
 * (`notifications.quietHours`).
 */
function readKeyPaths(parse: (input: unknown) => unknown): string[] {
  const paths = new Set<string>();
  const recorder = (path: string): object =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (typeof key !== "string") return undefined;
          const next = path ? `${path}.${key}` : key;
          paths.add(next);
          return recorder(next);
        },
      },
    );
  parse(recorder(""));
  return [...paths];
}

interface ReferenceRow {
  section: string;
  key: string;
  type: string;
  defaultCell: string;
}

/** The rows of every Key | Type | Default | Description table, by H2 section. */
function referenceRows(page: string): { rows: ReferenceRow[]; problems: string[] } {
  const rows: ReferenceRow[] = [];
  const problems: string[] = [];
  let section = "";
  let inFence = false;
  let header: string[] | null = null;
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\||\|$/gu, "")
      .split(/(?<!\\)\|/u)
      .map((cell) => cell.trim());
  for (const line of page.split("\n")) {
    if (line.startsWith("```")) inFence = !inFence;
    if (inFence) continue;
    if (line.startsWith("## ")) section = line.slice(3).trim();
    if (!line.trim().startsWith("|")) {
      header = null;
      continue;
    }
    const row = cells(line);
    if (header === null) {
      header = row;
      if (row.join("|") !== TABLE_HEADER.join("|"))
        problems.push(`a table in "${section}" has the header ${row.join(" | ")}`);
      continue;
    }
    if (row.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    const key = /^`([^`]+)`$/u.exec(row[0] ?? "")?.[1];
    if (!key) {
      problems.push(`a row in "${section}" has no key in backticks: ${line.trim()}`);
      continue;
    }
    rows.push({ section, key, type: row[1] ?? "", defaultCell: row[2] ?? "" });
  }
  return { rows, problems };
}

function valueAt(value: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (node, key) =>
        node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined,
      value,
    );
}

interface FileSpec {
  /** The H2 heading of the file's section on the page. */
  section: string;
  keys: KeySet;
  /** The parsed defaults; each row's Default cell must show its value. */
  defaults?: unknown;
  /** Keys the source validates but the release does not read: no rows. */
  unread?: string[];
}

/** Everything the page gets wrong about the files' keys. */
function referenceProblems(page: string, files: FileSpec[]): string[] {
  const { rows, problems } = referenceRows(page);
  for (const file of files) {
    const documented = rows.filter((row) => row.section === file.section);
    if (documented.length === 0) problems.push(`the page has no "## ${file.section}" tables`);
    const seen = new Set<string>();
    for (const row of documented) {
      if (seen.has(row.key)) problems.push(`${file.section}: \`${row.key}\` has two rows`);
      seen.add(row.key);
      const unread = file.unread?.find((root) => isUnder(row.key, root));
      if (unread !== undefined) {
        problems.push(
          `${file.section}: \`${row.key}\` is in \`${unread}\`, which this release does not read, so it gets no row`,
        );
        continue;
      }
      if (!file.keys.all.has(row.key)) {
        problems.push(`${file.section}: \`${row.key}\` is not a key tmux-ide reads`);
        continue;
      }
      if (file.defaults !== undefined && file.keys.leaves.has(row.key)) {
        const value = valueAt(file.defaults, row.key);
        const expected =
          value === undefined || value === null ? NO_DEFAULT : `\`${JSON.stringify(value)}\``;
        if (row.defaultCell !== expected)
          problems.push(
            `${file.section}: \`${row.key}\` shows the default ${row.defaultCell}, but it is ${expected}`,
          );
      }
    }
    for (const key of file.keys.leaves) {
      if (!seen.has(key)) problems.push(`${file.section}: \`${key}\` has no row`);
    }
  }
  for (const row of rows) {
    if (!files.some((file) => file.section === row.section))
      problems.push(`\`${row.key}\` is in "${row.section}", which names no config file`);
  }
  return problems;
}

const workspacePaths = schemaKeyPaths(WorkspaceConfigV1SchemaZ);
const workspaceKeys = keySet(
  workspacePaths.filter((path) => !UNREAD_WORKSPACE_KEYS.some((root) => isUnder(path, root))),
);
const globalKeys = keySet([
  ...readKeyPaths(parseAppConfig),
  ...readKeyPaths(parseNotificationPrefs),
]);
const globalDefaults = {
  ...parseAppConfig(undefined),
  notifications: parseNotificationPrefs(undefined),
};
const files: FileSpec[] = [
  { section: "Workspace file", keys: workspaceKeys, unread: UNREAD_WORKSPACE_KEYS },
  { section: "Global config", keys: globalKeys, defaults: globalDefaults },
];

function readPage(path: string): string {
  if (!existsSync(path)) throw new Error(`${path} does not exist`);
  return readFileSync(path, "utf8");
}

/** The first paragraph after the frontmatter. */
function firstParagraph(page: string): string {
  const body = page.replace(/^---\n[\s\S]*?\n---\n/u, "").trimStart();
  return body.split(/\n\s*\n/u)[0] ?? "";
}

describe("configuration reference (docs/content/docs/configuration-reference.mdx)", () => {
  it("lists every workspace.yml and config.json key, with the real global defaults", () => {
    expect(referenceProblems(readPage(referencePath), files)).toEqual([]);
  });

  it("keeps the unread list to top-level workspace.yml keys the schema has", () => {
    const topLevel = workspacePaths.filter((path) => !/[.[]/u.test(path));
    for (const key of UNREAD_WORKSPACE_KEYS) expect(topLevel, key).toContain(key);
  });

  it("is linked from the guide's first paragraph, and links back", () => {
    expect(firstParagraph(readPage(guidePath))).toContain("](/docs/configuration-reference)");
    expect(firstParagraph(readPage(referencePath))).toContain("](/docs/configuration)");
  });

  it("reads the keys from the sources and catches a page that drifts", () => {
    // The sources: a sample of keys from each, so a broken walk can't pass empty.
    for (const key of [
      "version",
      "terminal.rows",
      "terminal.rows[].size",
      "terminal.rows[].panes[].env",
      "terminal.theme.accent",
    ])
      expect(workspaceKeys.all, key).toContain(key);
    expect(workspaceKeys.leaves).not.toContain("terminal.rows");
    expect(
      [...workspaceKeys.all].filter((key) =>
        UNREAD_WORKSPACE_KEYS.some((root) => isUnder(key, root)),
      ),
    ).toEqual([]);
    for (const key of [
      "app.kittyKeys",
      "theme.preset",
      "theme.light",
      "theme.status.blocked",
      "keys.panels.config",
      "notifications.enabled",
      "notifications.quietHours.end",
    ])
      expect(globalKeys.leaves, key).toContain(key);

    const page = readPage(referencePath);
    const drift = (mutated: string) => referenceProblems(mutated, files).join("\n");
    expect(page).toContain("| `app.kittyKeys` ");
    expect(drift(page.replace(/^\| `app\.kittyKeys` .*\n/mu, ""))).toContain(
      "`app.kittyKeys` has no row",
    );
    expect(drift(page.replace("| `before` ", "| `beforeAll` "))).toContain(
      "`beforeAll` is not a key tmux-ide reads",
    );
    expect(drift(page.replace("| `updater.tickMs` ", "| `updater.tick` "))).toContain(
      "`updater.tick` is not a key tmux-ide reads",
    );
    expect(
      drift(page.replace(/(\| `updater\.snapshotEvery` +\| integer \| )`15`/u, "$1`10`")),
    ).toContain("`updater.snapshotEvery` shows the default `10`, but it is `15`");
    expect(drift(page.replace(/(\| `theme\.preset` +\| string +\| )—/u, '$1`"tokyo"`'))).toContain(
      "`theme.preset` shows the default",
    );
    expect(drift(page.replace("| Key ", "| Name "))).toContain("has the header Name");
    const terminalRow = /^\| `terminal` .*\n/mu;
    expect(page).toMatch(terminalRow);
    expect(
      drift(page.replace(terminalRow, "$&| `missions` | object | — | Mission defaults. |\n")),
    ).toContain("`missions` is in `missions`, which this release does not read, so it gets no row");
    expect(
      drift(page.replace(terminalRow, "$&| `app.views` | list | — | App views. |\n")),
    ).toContain("`app.views` is in `app`, which this release does not read");

    // A key the sources gain, or one taken off the unread list, needs a row.
    const grown: FileSpec[] = [
      { ...files[0]!, keys: keySet([...workspaceKeys.all, "terminal.rows[].panes[].shell"]) },
      files[1]!,
    ];
    expect(referenceProblems(page, grown).join("\n")).toContain(
      "`terminal.rows[].panes[].shell` has no row",
    );
    const missionsRead: FileSpec[] = [
      {
        ...files[0]!,
        keys: keySet([...workspaceKeys.all, "missions"]),
        unread: UNREAD_WORKSPACE_KEYS.filter((key) => key !== "missions"),
      },
      files[1]!,
    ];
    expect(referenceProblems(page, missionsRead).join("\n")).toContain("`missions` has no row");
  });
});
