import {
  projectApplicationShellV1,
  type ApplicationShellDockMode,
  type ApplicationShellProjectionV1,
  type DockToolId,
  type FocusZone,
  type PrimaryWorkspaceModeId,
  type SemanticFocusTarget,
} from "@tmux-ide/contracts";

type Status = "idle" | "working" | "blocked";

export interface ShellProjectionFixture {
  readonly projectName?: string;
  readonly rootLabel?: string;
  readonly workspaceName: string;
  readonly activeMode?: PrimaryWorkspaceModeId;
  readonly dockMode?: ApplicationShellDockMode;
  readonly focusZone?: FocusZone;
  /** The pane that has the focus and the keyboard. */
  readonly paneId?: string | null;
  /** Where the focus goes back to when the open palette closes. */
  readonly paletteReturn?: SemanticFocusTarget | null;
  readonly sessions: readonly { readonly name: string; readonly status: Status }[];
  readonly activeSession: string;
  readonly agents?: readonly {
    readonly paneId: string;
    readonly name: string;
    readonly status: Status;
  }[];
  readonly message?: string;
}

const CONNECTION = { idle: "connected", working: "connected", blocked: "reconnecting" } as const;
const ACTIVITY = { idle: "idle", working: "running", blocked: "waiting" } as const;
const ACTIVE_TOOL: DockToolId = "missions";

/** What the daemon sends a screen for one session, made by the function the daemon uses. */
export function shellProjection(fixture: ShellProjectionFixture): ApplicationShellProjectionV1 {
  const { workspaceName, paneId = null, paletteReturn = null, message = "ready" } = fixture;
  const projectName = fixture.projectName ?? "tmux-ide";
  const sessions = fixture.sessions.map(({ name, status }) => ({
    id: `session.${name}`,
    label: name,
    state: CONNECTION[status],
    active: name === fixture.activeSession,
  }));
  const tool = { unreadCount: 0, disabledReason: null };
  return projectApplicationShellV1({
    project: {
      id: `project.${projectName}`,
      name: projectName,
      rootLabel: fixture.rootLabel ?? "/workspace/tmux-ide",
      readiness: { state: "ready", facts: [message], warnings: [] },
    },
    workspace: {
      id: `workspace.${workspaceName}`,
      name: workspaceName,
      activeMode: fixture.activeMode ?? "terminals",
      session: sessions.find(({ active }) => active)!,
      sidebar: {
        sessions,
        agents: (fixture.agents ?? []).map((agent) => ({
          id: `agent.${agent.paneId}`,
          name: agent.name,
          harness: "codex",
          activity: ACTIVITY[agent.status],
          paneId: agent.paneId,
          attention: agent.status === "blocked",
        })),
      },
    },
    dock: {
      mode: fixture.dockMode ?? "collapsed",
      activeTool: ACTIVE_TOOL,
      tools: [
        {
          ...tool,
          id: "files",
          label: "Files",
          shortcut: "F3",
          data: { kind: "files", selectedResourceId: null, fileCount: 0 },
        },
        {
          ...tool,
          id: "changes",
          label: "Changes",
          shortcut: "F4",
          data: { kind: "changes", selectedResourceId: null, changeCount: 0 },
        },
        {
          ...tool,
          id: "missions",
          label: "Missions",
          shortcut: "F6",
          data: {
            kind: "missions",
            missionId: "mission.workspace",
            title: "Workspace missions",
            status: "running",
            goalCount: 0,
            taskCount: 0,
          },
        },
        {
          ...tool,
          id: "activity",
          label: "Activity",
          shortcut: "F9",
          data: { kind: "activity", eventCount: 0, latestEventLabel: null },
        },
      ],
    },
    focus: {
      windowActivity: "active",
      focusZone: fixture.focusZone ?? "terminal",
      appFocusedPaneId: paneId,
      terminalInputPaneId: paneId,
      layoutSelectedPaneId: null,
      overlays: paletteReturn
        ? [
            {
              id: "overlay.command-palette",
              kind: "command-palette",
              focusReturnTarget: paletteReturn,
            },
          ]
        : [],
    },
    connection: {
      state: "connected",
      message,
      safeState: "The tmux session and agent processes remain active",
      nextAction: "Open the command palette for workspace actions",
    },
  });
}
