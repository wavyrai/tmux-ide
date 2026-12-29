import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A program that never answers and, like tmux, ends with status 0 when it is
 * asked to stop (SIGTERM). To Node that is a success without output.
 */
export function writeSlowTmux(folder: string): string {
  const path = join(folder, "tmux");
  writeFileSync(path, "#!/bin/sh\ntrap 'exit 0' TERM\nwhile :; do sleep 0.05; done\n", {
    mode: 0o755,
  });
  return path;
}
