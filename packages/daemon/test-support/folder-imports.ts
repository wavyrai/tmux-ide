import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";

/** The files directly in the source folder, counted as one folder. */
export const ROOT_FOLDER = "(root)";

/** One import from one folder to another, as `from -> to`, relative to the source folder. */
export interface FolderImport {
  readonly from: string;
  readonly to: string;
}

const folderOf = (file: string): string =>
  file.includes("/") ? file.slice(0, file.indexOf("/")) : ROOT_FOLDER;

/**
 * Source files below `root`, without the tests. A helper beside a folder's tests
 * is no test itself, so it counts for that folder.
 */
export function sourceFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .filter((file) => !/\.(?:test|spec)\.[cm]?[jt]sx?$|^__tests__\//u.test(file))
    .sort();
}

/** Where the source folder is in the repository, for imports that leave it and come back. */
const SOURCE = "/packages/daemon/src/";
const OWN_NAME = /^@tmux-ide\/daemon(?:\/|$)/u;

/**
 * What a file imports: with `import` and `export … from`, also of types, with
 * `import()`, `require()` and a reference path. It reads the syntax tree, because
 * a scan of the text alone loses its way after a backtick in a regex.
 */
function specifiers(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const found = tree.referencedFiles.map(({ fileName }) => `./${fileName}`);
  const add = (node: ts.Node | undefined, what: string): void => {
    // `import(require.resolve("a"))` is an import of a.
    if (node && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
      if (node.expression.name.text === "resolve") return add(node.arguments[0], what);
    if (node && ts.isStringLiteralLike(node)) found.push(node.text);
    else throw new Error(`${file} has ${what} of something other than a fixed text`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, "an import");
    else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier, "an export");
    } else if (ts.isExternalModuleReference(node)) add(node.expression, "a require");
    else if (ts.isImportTypeNode(node))
      add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, "an import");
    else if (ts.isCallExpression(node)) {
      const called = node.expression;
      if (called.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], "an import()");
      else if (ts.isIdentifier(called) && called.text === "require")
        add(node.arguments[0], "a require()");
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/**
 * Every import that goes from one folder to another. Throws for one it can't
 * follow, so that it doesn't go unseen. Not seen: a `require` under another name,
 * `require.resolve()` on its own, `declare module "../a"`, a path into the built
 * package, and a file that is only opened by its path or URL.
 */
export function folderImports(
  files: readonly string[],
  read: (file: string) => string,
): FolderImport[] {
  const known = new Set(files);
  const found = new Map<string, FolderImport>();
  for (const from of files) {
    for (const specifier of specifiers(from, read(from))) {
      if (OWN_NAME.test(specifier))
        throw new Error(`${from} imports ${specifier}. Use the path of the file instead.`);
      if (!specifier.startsWith(".")) continue;
      const absolute = posix.join(SOURCE, from, "..", specifier);
      if (!`${absolute}/`.startsWith(SOURCE)) continue;
      const path = absolute.slice(SOURCE.length);
      const to = /\.(?![cm]?[jt]sx?$)\w+$/u.test(path)
        ? ([path, `${path}.ts`, `${path}.tsx`].find((file) => known.has(file)) ?? path) // Such as JSON.
        : [
            path,
            path.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2"),
            path.replace(/\.jsx?$/u, ".tsx"),
            `${path}.ts`,
            `${path}.tsx`,
            posix.join(path, "index.ts"),
            posix.join(path, "index.tsx"),
          ].find((candidate) => known.has(candidate));
      if (to === undefined)
        throw new Error(`${from} imports ${specifier}, and no source file has that name`);
      if (folderOf(from) !== folderOf(to)) found.set(`${from} -> ${to}`, { from, to });
    }
  }
  return [...found.values()];
}

export const readFrom = (root: string) => (file: string) => readFileSync(join(root, file), "utf8");

/** Imports from a folder to one that is higher in `order`, which runs from low to high. */
export function backwardImports(
  imports: readonly FolderImport[],
  order: readonly string[],
): string[] {
  const height = (file: string): number => {
    const place = order.indexOf(folderOf(file));
    if (place === -1)
      throw new Error(`${folderOf(file)}/ has no place in FOLDERS yet. Add it, from low to high.`);
    return place;
  };
  return imports
    .filter(({ from, to }) => height(from) < height(to))
    .map(({ from, to }) => `${from} -> ${to}`)
    .sort();
}

/** What is wrong with the list, in words that say what to do. Empty when it is right. */
export function listProblems(listed: readonly string[], actual: readonly string[]): string[] {
  const now = new Set(actual);
  const allowed = new Set(listed);
  return [
    ...actual
      .filter((line) => !allowed.has(line))
      .map(
        (line) =>
          `New backward import: ${line}\n` +
          `  ${folderOf(line)} is lower than ${folderOf(line.split(" -> ")[1]!)}. Move the shared part down, or pass it in from above. ` +
          `Don't add it to the list; only a moved or renamed file may change its line.`,
      ),
    ...listed
      .filter((line) => !now.has(line))
      .map((line) => `Gone, so delete this line from the list: ${line}`),
    ...listed
      .filter((line, index) => index > 0 && line <= listed[index - 1]!)
      .map((line) => `Not in order, or twice in the list: ${line}`),
  ];
}
