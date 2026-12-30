import type { PaneInfo } from "@tmux-ide/contracts";
import { SESSIONS_ARGS } from "../src/command-center/discovery.ts";

interface SessionFixture {
  readonly name: string;
  readonly dir: string;
  readonly panes?: readonly (Partial<PaneInfo> & { readonly semanticPaneId?: string })[];
}

/** What tmux answers to `SESSIONS_ARGS`, so a test needs not know the format. */
export function sessionRows(...sessions: SessionFixture[]): string {
  return sessions
    .flatMap(({ name, dir, panes = [{}] }) =>
      panes.map((pane, index) => {
        const values: Readonly<Record<string, unknown>> = {
          session_name: name,
          window_active: 1,
          pane_id: pane.id ?? `%${index + 1}`,
          pane_index: pane.index ?? index,
          pane_title: pane.title,
          pane_current_command: pane.currentCommand ?? "zsh",
          pane_width: pane.width ?? 80,
          pane_height: pane.height ?? 24,
          pane_active: (pane.active ?? index === 0) ? 1 : 0,
          pane_current_path: dir,
          "@ide_role": pane.role,
          "@ide_name": pane.name,
          "@ide_type": pane.type,
          "@tmux_ide_pane_id": pane.semanticPaneId,
        };
        return SESSIONS_ARGS.at(-1)!.replaceAll(/#\{(?:qa:)?([^}]+)\}/gu, (_, key: string) =>
          String(values[key] ?? ""),
        );
      }),
    )
    .join("\n");
}
