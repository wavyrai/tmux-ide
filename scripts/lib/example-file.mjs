import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Writes a file of example messages that a script makes for the Rust tests.
 * With `--check` it writes nothing and fails when the file is not what the
 * script makes now. `contents` says what to compare when not every byte counts.
 */
export function writeExample(file, text, contents = (made) => made) {
  const path = fileURLToPath(file);
  if (!process.argv.includes("--check")) {
    writeFileSync(path, text);
    return;
  }
  console.log(`checked ${path}`);
  if (contents(readFileSync(path, "utf8")) === contents(text)) return;
  console.error(`old ${path}`);
  process.exitCode = 1;
}
