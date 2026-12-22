import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The package's `templates/` folder. An absolute `TMUX_IDE_TEMPLATES_DIR`
 * replaces it. Otherwise it is one level up from the bundled `bin/cli.js`, or
 * four levels up from this file in the source tree. Returns the first that
 * exists, else the bundled-layout guess.
 */
export function templatesDir(
  here: string = dirname(fileURLToPath(import.meta.url)),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.TMUX_IDE_TEMPLATES_DIR;
  if (configured && isAbsolute(configured)) return configured;
  const candidates = [
    join(here, "../templates"), // bundled bin/cli.js → package root
    join(here, "../../../../templates"), // source src/lib → repo root
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}
