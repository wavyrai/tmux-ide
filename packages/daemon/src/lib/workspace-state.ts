import { isAbsolute, relative, resolve, sep } from "node:path";

import type { WorkspacePaneCwd } from "@tmux-ide/contracts";

function requireProjectRoot(projectRoot: string): string {
  const root = cleanRequiredText(projectRoot, 4096);
  if (!root || !isAbsolute(root)) throw new Error("workspace project root must be absolute");
  return resolve(root);
}

export function normalizePaneCwd(cwd: string | null, projectRoot: string): WorkspacePaneCwd | null {
  if (cwd === null) return null;
  const absolutePath = resolve(projectRoot, cwd);
  const portablePath = relative(projectRoot, absolutePath);
  const remainsInsideProject =
    portablePath === "" ||
    (portablePath !== ".." && !portablePath.startsWith(`..${sep}`) && !isAbsolute(portablePath));
  return remainsInsideProject
    ? { kind: "project-relative", path: portablePath || "." }
    : { kind: "absolute", path: absolutePath };
}

export function materializePaneCwd(
  cwd: WorkspacePaneCwd | null,
  projectRoot: string,
): string | null {
  if (!cwd) return null;
  if (cwd.kind === "absolute") return cwd.path;
  const root = requireProjectRoot(projectRoot);
  const materialized = resolve(root, cwd.path.replace(/[/\\]+/gu, sep));
  const relativePath = relative(root, materialized);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`project-relative pane cwd "${cwd.path}" escapes checkout root`);
  }
  return materialized;
}

function cleanRequiredText(value: unknown, max: number): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes("\0")
    ? value
    : null;
}
