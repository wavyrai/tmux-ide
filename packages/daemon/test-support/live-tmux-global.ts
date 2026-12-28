import { readFileSync } from "node:fs";
import { chooseLiveTmux, liveTmuxLine, nameLiveTmux, putLiveTmuxFirst } from "./live-tmux.ts";
import installGuard from "./tmux-isolation-global.ts";

/** Vitest globalSetup of the live tests: choose their tmux, then guard it. */
export default function setup(): () => void {
  const tmux = chooseLiveTmux();
  putLiveTmuxFirst(tmux, process.env);
  const removeGuard = installGuard();
  const guarded = process.env.TMUX_IDE_TMUX_BIN!;
  // A guard inherited from a parent runner keeps the tmux that runner had.
  if (!readFileSync(guarded, "utf8").includes(`REAL='${tmux.executable}'`)) {
    removeGuard();
    throw new Error(`The tmux guard does not run the chosen tmux (${tmux.executable}).`);
  }
  nameLiveTmux(tmux, guarded, process.env);
  console.log(liveTmuxLine(tmux));
  return () => {
    // Again at the end, next to the result.
    console.log(liveTmuxLine(tmux));
    removeGuard();
  };
}
