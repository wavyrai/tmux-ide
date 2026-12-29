import { readFileSync, readdirSync } from "node:fs";
import { join, normalize } from "node:path";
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

/** Source files below `root`, without the tests. A helper beside a folder's tests counts for that folder. */
export function sourceFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .filter((file) => !/\.(?:test|spec)\.tsx?$|^__tests__\//u.test(file))
    .sort();
}

/**
 * Every import that goes from one folder to another: static, dynamic, type-only
 * and re-exports. The compiler finds them, so comments and strings don't count.
 * Throws for an import it can't follow, so that none goes unseen.
 */
export function folderImports(
  files: readonly string[],
  read: (file: string) => string,
): FolderImport[] {
  const known = new Set(files);
  const found = new Map<string, FolderImport>();
  for (const from of files) {
    for (const { fileName } of ts.preProcessFile(read(from), true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const path = normalize(join(from, "..", fileName));
      if (path.startsWith("..")) continue; // Outside the source folder.
      const to = [
        path,
        path.replace(/\.js(x?)$/u, ".ts$1"),
        path.replace(/\.jsx?$/u, ".tsx"),
        `${path}.ts`,
        `${path}.tsx`,
        join(path, "index.ts"),
        join(path, "index.tsx"),
      ].find((candidate) => known.has(candidate));
      if (to === undefined) {
        if (/\.(?!tsx?$|jsx?$)\w+$/u.test(path)) continue; // Not code, such as JSON.
        throw new Error(`${from} imports ${fileName}, and no source file has that name`);
      }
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
