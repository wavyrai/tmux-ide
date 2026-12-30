import type { ApplicationCatalogPhase } from "./application-home-catalog.ts";
import { ApplicationNewAgentDialog } from "./application-new-agent-dialog.tsx";
import type { createApplicationNewAgentOwner } from "./application-new-agent-owner.ts";
import {
  interactionForCurrentPane,
  nameForCurrentEndpoint,
} from "../ui/pane-interaction-presentation.ts";
import { isSidebarToggleKey } from "./application-sidebar-shortcuts.ts";
import {
  ApplicationMachineSidebar,
  type ApplicationMachineSidebarModel,
} from "./application-machine-sidebar.tsx";
import type { InteractionJournalEntry } from "@tmux-ide/contracts";
import type { ApplicationConnectionFeedback } from "../workspace/connection-feedback.ts";
import { appearanceDialogLayer } from "./application-shell-overlays.tsx";
import type { ApplicationAppearanceOwner } from "./application-appearance-owner.ts";
/* @jsxImportSource @opentui/solid */
import type { ApplicationShellProjectionV1 } from "@tmux-ide/contracts";
import type { Accessor, ComponentProps, JSX } from "solid-js";
import { Show, createMemo, createSignal } from "solid-js";

import { friendlySessionLabel } from "../terminal-text.ts";
import { ApplicationShell } from "../workspace/application-shell-view.tsx";
import {
  applicationShellHitTest,
  projectApplicationShell,
} from "../workspace/application-shell.ts";
import {
  ApplicationTerminalWorkspace,
  type ApplicationTerminalAgentIndicator,
} from "./application-terminal-workspace.tsx";
import {
  applicationPaletteCommands,
  type ApplicationPaletteCommand,
} from "./application-palette-input.ts";
import type { ApplicationPaneRenameDraft } from "./application-pane-rename-input.ts";
import { applicationShellViewport } from "./application-shell-viewport.ts";
import type { OverlayLayer } from "../ui/overlay-host.tsx";
import { ApplicationShellSidebar, ApplicationSidebarAgents } from "./application-shell-sidebar.tsx";
import { ApplicationShellOverlayStack } from "./application-shell-overlay-stack.tsx";
import { ApplicationHomeSurface } from "./application-shell-home.tsx";
import type { ApplicationHomeAgentPresentation } from "./application-home-agents-owner.ts";
import {
  MinimalPalette,
  NotificationToast,
  PaneRenameDialog,
} from "./application-shell-overlays.tsx";
import { ApplicationCatalogShell } from "./application-shell-catalog.tsx";
import { paneMenuPaletteCommand } from "../workspace/pane-action-menu-model.ts";
export {
  applicationHomeBrandVariant,
  type ApplicationHomeBrandVariant,
} from "./application-shell-home.tsx";
export { applicationPaletteKeyAction } from "./application-palette-input.ts";
export { applicationShellViewport } from "./application-shell-viewport.ts";

type TerminalWorkspaceProps = ComponentProps<typeof ApplicationTerminalWorkspace>;
export type RootSurface = "home" | "terminals";
type InputSource = "keyboard" | "mouse";
export type ApplicationShellKeyAction =
  | "home"
  | "terminals"
  | "palette-open"
  | "palette-close"
  | "sidebar-toggle";

export function applicationShellKeyAction(
  key: {
    readonly name: string;
    readonly shift?: boolean;
    readonly ctrl?: boolean;
    readonly meta?: boolean;
    readonly eventType?: string;
  },
  paletteOpen: boolean,
): ApplicationShellKeyAction | null {
  const name = key.name.toLowerCase();
  if (isSidebarToggleKey(key)) return "sidebar-toggle";
  if (name === "f1") return "home";
  if (name === "f2") return "terminals";
  if (name === "f5") return "palette-open";
  if (name === "escape" && paletteOpen) return "palette-close";
  return null;
}

export interface ApplicationShellViewProps {
  readonly machineSidebar?: ApplicationMachineSidebarModel;
  readonly sidebarVisible?: boolean;
  readonly machineColor?: string;
  readonly machineLabel?: string | null;
  readonly interactionObservation?: TerminalWorkspaceProps["interactionObservation"];
  readonly paneInteractions?: TerminalWorkspaceProps["paneInteractions"];
  readonly activityDaemonId?: () => string | null;
  readonly recentPaneActivity?: () => readonly InteractionJournalEntry[];
  readonly appearanceOwner?: ApplicationAppearanceOwner;
  readonly homeAgents?: ApplicationHomeAgentPresentation;
  readonly dimensions: Accessor<{ readonly width: number; readonly height: number }>;
  readonly surface: Accessor<RootSurface>;
  readonly semantic: Accessor<ApplicationShellProjectionV1 | null>;
  readonly generationStatus: Accessor<string>;
  readonly sessions: readonly string[] | Accessor<readonly string[]>;
  readonly selectedSession: Accessor<number>;
  readonly bootstrapNote: Accessor<string | null>;
  readonly connectionFeedback?: Accessor<ApplicationConnectionFeedback | null>;
  readonly onCancelOpen?: () => void;
  readonly onCopyConnectionDetails?: () => void;
  readonly catalogPhase?: Accessor<ApplicationCatalogPhase>;
  readonly catalogNote?: Accessor<string | null>;
  readonly paletteOpen: Accessor<boolean>;
  readonly newAgentOwner?: ReturnType<typeof createApplicationNewAgentOwner>;
  readonly paneRenameDialog?: Accessor<ApplicationPaneRenameDraft | null>;
  readonly paletteSelection?: Accessor<number>;
  readonly paletteReferencePage?: Accessor<"shortcuts" | "changes" | "help" | undefined>;
  readonly onPaletteReferenceChange?: (page: "shortcuts" | "changes" | "help" | undefined) => void;
  readonly paletteKeyboardHint?: Accessor<string>;
  readonly palettePreviewActive?: Accessor<boolean>;
  readonly onPaletteModalChange?: (open: boolean) => void;
  readonly paletteQuery?: Accessor<string>;
  readonly paletteDisabledReason?: (command: ApplicationPaletteCommand) => string | null;
  readonly onPaletteViewport?: (rows: number) => void;
  readonly onPaletteFavorite?: (command: ApplicationPaletteCommand) => void;
  readonly onPaletteSelect?: (index: number) => void;
  readonly paletteCommands?: Accessor<readonly ApplicationPaletteCommand[]>;
  readonly terminalRendererSource: Accessor<{
    readonly adapter: TerminalWorkspaceProps["adapter"];
    readonly rendererEpoch: TerminalWorkspaceProps["rendererEpoch"];
  } | null>;
  readonly layout: TerminalWorkspaceProps["layout"];
  readonly focusedPane: Accessor<string | null>;
  readonly rendererFocused?: Accessor<boolean>;
  readonly hostFocusTransitionOwner?: TerminalWorkspaceProps["hostFocusTransitionOwner"];
  readonly theme: TerminalWorkspaceProps["theme"];
  readonly palette: TerminalWorkspaceProps["palette"];
  readonly onOpenSurface: (surface: RootSurface, source: InputSource) => void;
  readonly onOpenSession: (sessionName: string, source: InputSource) => void;
  readonly onOpenAgent?: (sessionName: string, paneId: string, source: InputSource) => void;
  readonly onSetPaletteOpen: (open: boolean, source: InputSource) => void;
  readonly onPaletteActivate?: (
    command: ApplicationPaletteCommand,
    source: InputSource,
    confirmed?: boolean,
  ) => void;
  readonly onZoomPane?: (paneId: string) => void;
  readonly onCreateWindow?: () => void;
  readonly onCreateSession?: () => void;
  readonly onCycleTheme?: () => void;
  readonly onOpenTutorial?: () => void;
  readonly tutorialLabel?: string;
  readonly onBeginPaneRename?: (paneId: string, currentName: string) => void;
  readonly onCancelPaneRename?: () => void;
  readonly onSubmitPaneRename?: () => void;
  readonly onDismissNotification?: () => void;
  readonly paletteCloseArmed?: Accessor<boolean>;
  readonly onSelectPane: TerminalWorkspaceProps["onSelectPane"];
  readonly onSelectWindowLink?: TerminalWorkspaceProps["onSelectWindowLink"];
  readonly onUnlinkWindowLink?: TerminalWorkspaceProps["onUnlinkWindowLink"];
  readonly onResizePreview: TerminalWorkspaceProps["onResizePreview"];
  readonly onResizePane: TerminalWorkspaceProps["onResizePane"];
  readonly onCancelResize?: TerminalWorkspaceProps["onCancelResize"];
  readonly onResizePointerIngress?: TerminalWorkspaceProps["onResizePointerIngress"];
  readonly onWheelObservation?: TerminalWorkspaceProps["onWheelObservation"];
  readonly onTerminalInput?: TerminalWorkspaceProps["onTerminalInput"];
  readonly terminalGestureRuntime?: TerminalWorkspaceProps["terminalGestureRuntime"];
  readonly onApplicationMousePointerIngress?: TerminalWorkspaceProps["onApplicationMousePointerIngress"];
  readonly onOpenLink?: TerminalWorkspaceProps["onOpenLink"];
  readonly copyFeedback?: TerminalWorkspaceProps["copyFeedback"];
  readonly onCopyText?: TerminalWorkspaceProps["onCopyText"];
  readonly onSelectionCopyOwner?: TerminalWorkspaceProps["onSelectionCopyOwner"];
  readonly onSelectionKeyOwner?: TerminalWorkspaceProps["onSelectionKeyOwner"];
  readonly onWindowPresented?: TerminalWorkspaceProps["onWindowPresented"];
  readonly onInteraction?: () => void;
}

/** Pure Solid composition over the WorkspaceClient semantic projection. */
export function ApplicationShellView(props: ApplicationShellViewProps): JSX.Element {
  const [scrollback, setScrollback] = createSignal(false);
  const projection = createMemo(() => {
    const semantic = props.semantic();
    if (!semantic) return null;
    return projectApplicationShell({
      width: props.dimensions().width,
      height: props.dimensions().height,
      preferredSidebarWidth: props.sidebarVisible === false ? 0 : 28,
      shell: semantic,
      hoveredTabIndex: null,
      quitHint: "^q quit",
    });
  });
  // Generation snapshots and semantic projections are immutable publications,
  // so both wrappers are freshly allocated for ordinary authority/presence
  // progress. Preserve the terminal owner unless the actual renderer changes.
  const terminalRendererSource = createMemo(() => props.terminalRendererSource(), undefined, {
    equals: (previous, next) =>
      previous?.adapter === next?.adapter && previous?.rendererEpoch === next?.rendererEpoch,
  });
  // This stable reactive facade keeps Solid/OpenTUI ownership anchored while
  // exposing every property from the latest immutable semantic projection.
  let lastProjection: NonNullable<ReturnType<typeof projection>> | null = null;
  const retainedProjection = new Proxy({} as NonNullable<ReturnType<typeof projection>>, {
    get: (_target, property) => {
      const current = projection();
      if (current) lastProjection = current;
      // Component-local keyboard handlers can finish an admitted event while
      // the semantic owner is being replaced or disposed. Preserve the last
      // immutable publication for that bounded tail instead of dereferencing
      // a projection that has already become unavailable.
      const readable = current ?? lastProjection;
      return readable ? Reflect.get(readable, property) : undefined;
    },
  });
  // Appearance is reactive presentation, not workspace identity. Keeping this
  // facade resident preserves client-local reading views across theme changes.
  const appearance = {
    shell: retainedProjection,
    get theme() {
      return props.theme;
    },
    get palette() {
      return props.palette;
    },
  };
  const projectionOwner = createMemo(() => (projection() ? appearance : null));
  const nativePaneIdentities = createMemo(
    () =>
      new Map(
        (props.semantic()?.terminalInventory?.resources ?? []).flatMap((resource) =>
          resource.attachability.status === "available" && resource.nativeIdentity
            ? [[resource.attachability.semanticPaneId, resource.nativeIdentity] as const]
            : [],
        ),
      ),
  );
  const interactionEndpoints = createMemo(
    () =>
      new Map(
        (props.semantic()?.terminalInventory?.resources ?? []).flatMap((resource) =>
          resource.attachability.status === "available" && resource.interactionEndpoint
            ? [[resource.attachability.semanticPaneId, resource.interactionEndpoint] as const]
            : [],
        ),
      ),
  );
  const agentIndicators = createMemo<ReadonlyMap<string, ApplicationTerminalAgentIndicator>>(
    () =>
      new Map(
        (props.semantic()?.sidebar.agents ?? []).flatMap((agent) =>
          agent.paneId
            ? [
                [
                  agent.paneId,
                  {
                    name: agent.name,
                    nameResolved: true,
                    activity: agent.activity,
                    attention: agent.attention,
                  },
                ] as const,
              ]
            : [],
        ),
      ),
  );
  const routeChromePointer = (x: number, y: number): void => {
    if (props.appearanceOwner?.pickerOpen()) return;
    const shell = projection();
    if (!shell) return;
    if (props.machineSidebar && props.surface() === "terminals") {
      const sidebar = shell.layout.sidebar;
      if (
        x >= sidebar.x &&
        x < sidebar.x + sidebar.width &&
        y >= sidebar.y &&
        y < sidebar.y + sidebar.height
      )
        return;
      props.machineSidebar.onBlur?.();
    }
    const hit = applicationShellHitTest(shell, x, y);
    if (hit?.kind === "view") props.onOpenSurface(hit.viewId, "mouse");
    else if (hit?.kind === "session" && props.surface() === "terminals")
      props.onOpenSession(hit.session, "mouse");
    else if (hit?.kind === "palette") props.onSetPaletteOpen(true, "mouse");
  };

  return (
    <Show
      when={projectionOwner()}
      keyed
      fallback={
        <ApplicationCatalogShell
          sidebarVisible={props.sidebarVisible}
          machineSidebar={props.machineSidebar}
          machineLabel={props.machineLabel}
          machineColor={props.machineColor}
          appearanceOwner={props.appearanceOwner}
          homeAgents={props.homeAgents}
          dimensions={props.dimensions}
          surface={props.surface}
          sessions={props.sessions}
          selectedSession={props.selectedSession}
          bootstrapNote={props.bootstrapNote}
          connectionFeedback={props.connectionFeedback}
          onCancelOpen={props.onCancelOpen}
          onCopyConnectionDetails={props.onCopyConnectionDetails}
          catalogPhase={props.catalogPhase}
          catalogNote={props.catalogNote}
          paletteOpen={props.paletteOpen}
          paletteSelection={props.paletteSelection}
          paletteQuery={props.paletteQuery}
          paletteReferencePage={props.paletteReferencePage}
          onPaletteReferenceChange={props.onPaletteReferenceChange}
          paletteKeyboardHint={props.paletteKeyboardHint}
          palettePreviewActive={props.palettePreviewActive}
          onPaletteModalChange={props.onPaletteModalChange}
          paletteDisabledReason={props.paletteDisabledReason}
          onPaletteSelect={props.onPaletteSelect}
          onPaletteViewport={props.onPaletteViewport}
          onPaletteFavorite={props.onPaletteFavorite}
          paletteCommands={props.paletteCommands}
          paletteCloseArmed={props.paletteCloseArmed}
          theme={props.theme}
          onOpenSurface={props.onOpenSurface}
          onOpenSession={props.onOpenSession}
          onSetPaletteOpen={props.onSetPaletteOpen}
          onPaletteActivate={props.onPaletteActivate}
          onCreateSession={props.onCreateSession}
          onCycleTheme={props.onCycleTheme}
          onOpenTutorial={props.onOpenTutorial}
          tutorialLabel={props.tutorialLabel}
        />
      }
    >
      {(appearance) => {
        const shell = appearance.shell;
        const overlayLayers = (): readonly OverlayLayer[] => {
          const layers: OverlayLayer[] = [];
          const note = props.bootstrapNote();
          if (note)
            layers.push({
              id: "notification",
              modal: false,
              dismissOnEscape: false,
              render: ({ active, zIndex }) => (
                <NotificationToast
                  note={note}
                  width={props.dimensions().width}
                  height={props.dimensions().height}
                  theme={appearance.theme}
                  active={active}
                  zIndex={zIndex}
                  onDismiss={props.onDismissNotification}
                />
              ),
            });
          if (props.paletteOpen())
            layers.push({
              id: "palette",
              render: ({ active, zIndex }) => (
                <MinimalPalette
                  width={props.dimensions().width}
                  height={props.dimensions().height}
                  selected={props.paletteSelection?.() ?? 0}
                  query={props.paletteQuery?.() ?? ""}
                  referencePage={props.paletteReferencePage?.()}
                  onReferenceChange={props.onPaletteReferenceChange}
                  keyboardHint={props.paletteKeyboardHint?.()}
                  previewActive={
                    props.palettePreviewActive?.() ?? props.rendererFocused?.() !== false
                  }
                  onModalChange={props.onPaletteModalChange}
                  disabledReason={props.paletteDisabledReason}
                  onSelect={props.onPaletteSelect}
                  onViewport={props.onPaletteViewport}
                  onFavorite={props.onPaletteFavorite}
                  closeArmed={props.paletteCloseArmed?.() ?? false}
                  commands={
                    props.paletteCommands?.() ?? applicationPaletteCommands(props.semantic())
                  }
                  theme={appearance.theme}
                  active={active}
                  zIndex={zIndex}
                  onActivate={(command) => {
                    if (props.onPaletteActivate) props.onPaletteActivate(command, "mouse");
                    else if (command === "home" || command === "terminals")
                      props.onOpenSurface(command, "mouse");
                  }}
                  onClose={() => props.onSetPaletteOpen(false, "mouse")}
                />
              ),
            });
          const agentDraft = props.newAgentOwner?.draft();
          if (agentDraft && props.newAgentOwner)
            layers.push({
              id: "new-agent",
              render: ({ active, zIndex }) => (
                <ApplicationNewAgentDialog
                  draft={agentDraft}
                  owner={props.newAgentOwner!}
                  width={props.dimensions().width}
                  height={props.dimensions().height}
                  theme={appearance.theme}
                  active={active}
                  zIndex={zIndex}
                />
              ),
            });
          const draft = props.paneRenameDialog?.();
          if (draft)
            layers.push({
              id: "pane-rename",
              render: ({ active, zIndex }) => (
                <PaneRenameDialog
                  draft={draft}
                  width={props.dimensions().width}
                  height={props.dimensions().height}
                  theme={appearance.theme}
                  active={active}
                  zIndex={zIndex}
                  onCancel={() => props.onCancelPaneRename?.()}
                  onSubmit={() => props.onSubmitPaneRename?.()}
                />
              ),
            });
          layers.push(
            ...appearanceDialogLayer(
              props.appearanceOwner,
              props.dimensions().width,
              props.dimensions().height,
            ),
          );
          return layers;
        };
        return (
          <box
            width={props.dimensions().width}
            height={props.dimensions().height}
            position="relative"
            overflow="hidden"
            onMouseDown={(event) => {
              props.onInteraction?.();
              routeChromePointer(event.x, event.y);
            }}
          >
            <ApplicationShell
              onFooterAction={(key) => {
                props.machineSidebar?.onBlur?.();
                if (key === "F6") props.machineSidebar?.onOpenSwitcher?.();
                else if (key === "F7") props.machineSidebar?.onOpenAttention?.();
                else
                  props.onPaletteActivate?.(
                    props.sidebarVisible === false ? "show-sidebar" : "hide-sidebar",
                    "mouse",
                  );
              }}
              footerContext={props.surface() === "home" ? "home" : "terminals"}
              scrollback={props.surface() === "terminals" && scrollback()}
              rightChips={
                props.surface() === "terminals" && props.dimensions().width >= 60
                  ? [
                      {
                        id: "workspace-context",
                        label: ` ${props.machineLabel ?? "Local"} · ${friendlySessionLabel(shell.activeSession)} `,
                      },
                    ]
                  : undefined
              }
              theme={appearance.theme}
              projection={shell}
              help="F5 commands"
              onHelp={() => props.onSetPaletteOpen(true, "mouse")}
              note={
                props.bootstrapNote() ??
                (props.copyFeedback
                  ? props.copyFeedback.copied
                    ? "Copied"
                    : "Copy unavailable"
                  : null) ??
                (props.generationStatus() === "read-only"
                  ? `Read-only input · select a pane to request control · shared tmux ${props.layout().current?.cols ?? "?"}×${props.layout().current?.rows ?? "?"}`
                  : props.generationStatus())
              }
              showToolStatus={false}
              showSidebar={props.surface() === "terminals" && props.sidebarVisible !== false}
              sidebar={
                <Show
                  when={props.machineSidebar}
                  fallback={
                    <ApplicationShellSidebar
                      shell={shell}
                      liveSessions={
                        typeof props.sessions === "function" ? props.sessions() : props.sessions
                      }
                      theme={appearance.theme}
                      onIntent={(intent) => {
                        if (intent.type === "session.open")
                          props.onOpenSession(intent.sessionName, intent.source);
                        else props.onOpenAgent?.(intent.sessionName, intent.paneId, intent.source);
                      }}
                    />
                  }
                >
                  {(model) => {
                    // Sizing, rows and pane labels share this render projection.
                    // Keep the navigation model and its action-time reads intact.
                    const groups = createMemo(() => model().groups());
                    return (
                      <ApplicationMachineSidebar
                        model={{ ...model(), groups }}
                        paneName={(endpoint) =>
                          nameForCurrentEndpoint(
                            groups().flatMap((group) => group.agents ?? []),
                            endpoint,
                          )
                        }
                        interactionForAgent={(agent) =>
                          interactionForCurrentPane(
                            props.paneInteractions?.(),
                            agent.interactionEndpoint,
                            agent.nativeIdentity,
                          )
                        }
                        onHelp={(source) => {
                          props.onSetPaletteOpen(true, source);
                          props.onPaletteReferenceChange?.("help");
                        }}
                        agentRows={
                          groups().some((group) => group.agents !== undefined)
                            ? 0
                            : shell.semantic.sidebar.agents.length
                        }
                        agents={
                          <ApplicationSidebarAgents
                            shell={shell}
                            theme={appearance.theme}
                            width={Math.max(1, shell.layout.sidebar.width - 1)}
                            onIntent={(intent) => {
                              if (intent.type !== "agent.open") return;
                              model().onBlur?.();
                              props.onOpenAgent?.(intent.sessionName, intent.paneId, intent.source);
                            }}
                          />
                        }
                        width={shell.layout.sidebar.width}
                        height={shell.layout.sidebar.height}
                        theme={appearance.theme}
                      />
                    );
                  }}
                </Show>
              }
            >
              <Show when={props.surface() !== "terminals"}>
                <ApplicationHomeSurface
                  {...props.homeAgents}
                  interactionObservation={props.interactionObservation}
                  paneInteractions={props.paneInteractions?.()}
                  recentPaneActivity={props.recentPaneActivity?.()}
                  activityDaemonId={props.activityDaemonId?.()}
                  project={shell.semantic.project.name}
                  status={props.generationStatus()}
                  note={props.bootstrapNote()}
                  width={shell.layout.width}
                  height={shell.content.height}
                  sessionCount={shell.semantic.sidebar.sessions.length}
                  session={friendlySessionLabel(shell.activeSession)}
                  agents={[...agentIndicators().values()]}
                  branded={true}
                  theme={appearance.theme}
                  onOpenTerminals={() => props.onOpenSurface("terminals", "mouse")}
                  onOpenCommands={() => props.onSetPaletteOpen(true, "mouse")}
                  onBrowseSessions={props.machineSidebar?.onOpenSwitcher}
                  onAddMachine={props.machineSidebar?.onAddMachine}
                  onCycleTheme={props.onCycleTheme}
                  onOpenTutorial={props.onOpenTutorial}
                  tutorialLabel={props.tutorialLabel}
                />
              </Show>
              <box
                visible={props.surface() === "terminals"}
                position="relative"
                width={shell.content.width}
                height={shell.content.height}
                overflow="hidden"
              >
                <Show
                  when={terminalRendererSource()}
                  keyed
                  fallback={
                    <ApplicationHomeSurface
                      project="Terminal workspace"
                      status={props.generationStatus()}
                      note={props.bootstrapNote() ?? "Waiting for a coherent terminal frame."}
                      width={shell.content.width}
                      height={shell.content.height}
                      sessionCount={shell.semantic.sidebar.sessions.length}
                      session={shell.activeSession}
                      branded={false}
                      theme={appearance.theme}
                      onOpenTerminals={() => props.onOpenSurface("terminals", "mouse")}
                      onOpenCommands={() => props.onSetPaletteOpen(true, "mouse")}
                    />
                  }
                >
                  {(source) => (
                    <ApplicationTerminalWorkspace
                      connectionStatus={props.generationStatus()}
                      onScrollbackChange={setScrollback}
                      layout={props.layout}
                      adapter={source.adapter}
                      rendererEpoch={source.rendererEpoch}
                      interactive={
                        props.surface() === "terminals" &&
                        !props.paletteOpen() &&
                        !props.paneRenameDialog?.() &&
                        !props.newAgentOwner?.draft() &&
                        !props.appearanceOwner?.pickerOpen()
                      }
                      width={shell.content.width}
                      height={Math.max(2, shell.content.height - 1)}
                      topOffset={1}
                      originX={shell.content.x}
                      originY={shell.content.y}
                      focusedPane={props.focusedPane()}
                      rendererFocused={
                        props.surface() === "terminals" &&
                        (props.rendererFocused?.() ?? props.focusedPane() !== null)
                      }
                      hostFocusTransitionOwner={props.hostFocusTransitionOwner}
                      theme={appearance.theme}
                      palette={appearance.palette}
                      agentIndicators={agentIndicators}
                      interactionObservation={props.interactionObservation}
                      paneInteractions={props.paneInteractions}
                      interactionEndpoints={interactionEndpoints}
                      interactionPaneName={(endpoint) =>
                        nameForCurrentEndpoint(
                          props.machineSidebar?.groups().flatMap((group) => group.agents ?? []) ??
                            [],
                          endpoint,
                        )
                      }
                      nativePaneIdentities={nativePaneIdentities}
                      onSelectPane={props.onSelectPane}
                      onSelectWindowLink={props.onSelectWindowLink}
                      onUnlinkWindowLink={props.onUnlinkWindowLink}
                      onCreateWindow={props.onCreateWindow}
                      onPaneContextAction={(paneId, action, currentName) => {
                        if (action === "rename-pane")
                          props.onBeginPaneRename?.(paneId, currentName);
                        else if (action === "zoom-pane") props.onZoomPane?.(paneId);
                        else
                          props.onPaletteActivate?.(paneMenuPaletteCommand(action), "mouse", true);
                      }}
                      onResizePreview={props.onResizePreview}
                      onResizePane={props.onResizePane}
                      onCancelResize={props.onCancelResize}
                      onResizePointerIngress={props.onResizePointerIngress}
                      onWheelObservation={props.onWheelObservation}
                      onTerminalInput={props.onTerminalInput}
                      terminalGestureRuntime={props.terminalGestureRuntime}
                      onApplicationMousePointerIngress={props.onApplicationMousePointerIngress}
                      onOpenLink={props.onOpenLink}
                      copyFeedback={props.copyFeedback}
                      onCopyText={props.onCopyText}
                      onSelectionCopyOwner={props.onSelectionCopyOwner}
                      onSelectionKeyOwner={props.onSelectionKeyOwner}
                      onWindowPresented={props.onWindowPresented}
                    />
                  )}
                </Show>
              </box>
            </ApplicationShell>
            <ApplicationShellOverlayStack
              width={props.dimensions().width}
              height={props.dimensions().height}
              layers={overlayLayers()}
              focusedOwner={
                props.focusedPane() ? `pane:${props.focusedPane()!}` : `surface:${props.surface()}`
              }
              isFocusMounted={(id) =>
                !id.startsWith("pane:") ||
                props.layout().current?.panes.some(({ pane }) => `pane:${pane}` === id) === true
              }
              restoreFocus={(id) => {
                // An intentional agent/window navigation supersedes the saved return target.
                if (id === `pane:${props.focusedPane()}`)
                  props.onSelectPane(id.slice("pane:".length));
              }}
              onIntent={({ id }) => {
                if (id === "new-agent") props.newAgentOwner?.cancel();
                else if (id === "pane-rename") props.onCancelPaneRename?.();
                else if (id === "palette") props.onSetPaletteOpen(false, "keyboard");
                else if (id === "notification") props.onDismissNotification?.();
              }}
            />
          </box>
        );
      }}
    </Show>
  );
}
