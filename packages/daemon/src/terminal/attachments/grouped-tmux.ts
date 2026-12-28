import { z } from "zod";
import {
  TerminalAttachmentSemanticTargetSchemaZ,
  TerminalAttachmentGeometryOwnershipSchemaZ,
  TerminalAttachmentViewerModeSchemaZ,
  TerminalAttachmentViewportSchemaZ,
  refuseReadOnlyGeometryOwner,
  type TerminalAttachmentGeometryOwnership,
  type TerminalAttachmentSemanticTarget,
  type TerminalAttachmentViewerMode,
  type TerminalAttachmentViewport,
} from "@tmux-ide/contracts";

/** Namespace reserved for daemon-owned, disposable grouped view sessions. */
export const GROUPED_TMUX_VIEW_SESSION_PREFIX = "_tmux-ide-view-v1-" as const;
/**
 * Session-local ownership proof. tmux has no pane/window scope for environment
 * entries, unlike `@` user options whose effective format value can be
 * shadowed by a linked pane or window.
 */
export const GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT = "TMUX_IDE_ATTACHMENT_VIEW" as const;
export const GROUPED_TMUX_MAX_GENERATION = 65_535;
const GROUPED_TMUX_PLACEHOLDER_WINDOW = "__tmux_ide_attachment_placeholder" as const;
/** Printed when the view session is not in the expected state. */
export const VIEW_PROOF_MISMATCH_SENTINEL = "__tmux_ide_view_proof_mismatch_v1__";
const GROUPED_TMUX_PLACEHOLDER_COMMAND = "exec sleep 2147483647" as const;

const RuntimeSessionIdSchemaZ = z
  .string()
  .max(32)
  .regex(/^\$(?:0|[1-9][0-9]*)$/u, "source session id must be a tmux runtime id");
const RuntimeWindowIdSchemaZ = z
  .string()
  .max(32)
  .regex(/^@(?:0|[1-9][0-9]*)$/u, "source window id must be a tmux runtime id");
const RuntimePaneIdSchemaZ = z
  .string()
  .max(32)
  .regex(/^%(?:0|[1-9][0-9]*)$/u, "source pane id must be a tmux runtime id");

/**
 * This input exists only behind the daemon's semantic-id resolver. In
 * particular, its runtime ids are not part of the browser contract.
 */
export const GroupedTmuxAttachmentPlanInputSchemaZ = z
  .object({
    attachmentId: z.uuid(),
    generation: z.number().int().min(0).max(GROUPED_TMUX_MAX_GENERATION),
    target: TerminalAttachmentSemanticTargetSchemaZ,
    viewerMode: TerminalAttachmentViewerModeSchemaZ,
    geometryOwnership: TerminalAttachmentGeometryOwnershipSchemaZ.default("passive"),
    viewport: TerminalAttachmentViewportSchemaZ,
    source: z
      .object({
        sessionId: RuntimeSessionIdSchemaZ,
        windowId: RuntimeWindowIdSchemaZ,
        runtimePaneId: RuntimePaneIdSchemaZ,
        /**
         * The resolved window's live pane count (m41 attach-2). The planner
         * links the WHOLE window, so this is a window proof, not a per-pane
         * gate: any positive count is valid. Single-pane windows keep passing
         * `1`, so their plans stay byte-identical.
         */
        windowPaneCount: z.number().int().positive(),
      })
      .strict(),
  })
  .strict()
  .superRefine(refuseReadOnlyGeometryOwner);
export type GroupedTmuxAttachmentPlanInput = z.infer<typeof GroupedTmuxAttachmentPlanInputSchemaZ>;

export interface TmuxArgvPlan {
  readonly executable: "tmux";
  readonly argv: readonly string[];
}

export interface TmuxOutputGate {
  readonly query: TmuxArgvPlan;
  readonly expectedStdout: string;
}

export interface GroupedTmuxAttachmentPlan {
  readonly identity: {
    readonly attachmentId: string;
    readonly generation: number;
    readonly viewSessionName: string;
    readonly markerEnvironment: typeof GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT;
    readonly markerValue: string;
    readonly semanticTarget: TerminalAttachmentSemanticTarget;
    readonly durableSource: {
      readonly sessionId: string;
      readonly windowId: string;
      readonly runtimePaneId: string;
    };
  };
  readonly viewerMode: TerminalAttachmentViewerMode;
  /** Whether this attachment's client drives the origin window's size. */
  readonly geometryOwnership: TerminalAttachmentGeometryOwnership;
  readonly viewport: TerminalAttachmentViewport;
  readonly create: {
    readonly absenceProbe: TmuxArgvPlan;
    readonly command: TmuxArgvPlan;
    /** After a create that failed: ends the view if nothing was linked into it. */
    readonly endEmptyView: TmuxArgvPlan;
  };
  readonly attach: TmuxArgvPlan;
  readonly detach: TmuxArgvPlan;
  readonly recover: {
    readonly existenceProbe: TmuxArgvPlan;
    readonly ownership: TmuxOutputGate;
    /** Attach may proceed only when this exact one-window topology matched. */
    readonly topology: TmuxOutputGate;
    readonly reconcile: readonly TmuxArgvPlan[];
    readonly attach: TmuxArgvPlan;
  };
  /** The executor may run `command` only when `ownership` matched exactly. */
  readonly cleanup: {
    readonly ownership: TmuxOutputGate;
    readonly command: TmuxArgvPlan;
  };
}

function tmux(argv: readonly string[]): TmuxArgvPlan {
  return { executable: "tmux", argv };
}

/**
 * Derived only from a UUID and a bounded collision generation. Semantic names
 * never become tmux session names or target syntax.
 */
export function groupedTmuxViewSessionName(attachmentId: string, generation: number): string {
  const parsed = GroupedTmuxAttachmentPlanInputSchemaZ.shape.attachmentId.parse(attachmentId);
  const parsedGeneration = z
    .number()
    .int()
    .min(0)
    .max(GROUPED_TMUX_MAX_GENERATION)
    .parse(generation);
  return `${GROUPED_TMUX_VIEW_SESSION_PREFIX}${parsed.replaceAll("-", "").toLowerCase()}-${parsedGeneration.toString(36)}`;
}

function markerValue(attachmentId: string, generation: number): string {
  return `v1:${attachmentId.toLowerCase()}:${generation}`;
}

function viewWindowTarget(viewSessionName: string, windowId: string): string {
  return `${viewSessionName}:${windowId}`;
}

/** The view's current window is the placeholder. */
const onPlaceholder = (sourceWindowId: string) =>
  `#{&&:#{==:#{window_name},${GROUPED_TMUX_PLACEHOLDER_WINDOW}},#{!=:#{window_id},${sourceWindowId}}}`;

/** Ends a view that shows only the placeholder; no window of the user's is in it. */
function endEmptyViewArgv(viewSessionName: string, sourceWindowId: string): string[] {
  return [
    "if-shell",
    "-F",
    "-t",
    `${viewSessionName}:`,
    `#{&&:${onPlaceholder(sourceWindowId)},#{==:#{session_windows},1}}`,
    `kill-session -t =${viewSessionName}`,
  ];
}

/**
 * Removes the placeholder once the source window is linked beside it (#1141).
 *
 * tmux 3.8 refuses to unlink a window that is in one session only, so this
 * needs `-k`, which ends such a window. It must never be the source: the view
 * has to have exactly two windows, its current one the placeholder and the
 * other the source. tmux runs nothing between the check and the unlink.
 */
function removePlaceholderArgv(viewSessionName: string, sourceWindowId: string): string[] {
  const current = `${viewSessionName}:`;
  const linked = `#{&&:#{==:#{session_windows},2},#{==:#{W:#{?#{==:#{window_id},${sourceWindowId}},linked,}},linked}}`;
  return [
    "if-shell",
    "-F",
    "-t",
    current,
    `#{&&:${onPlaceholder(sourceWindowId)},${linked}}`,
    `unlink-window -k -t ${current}`,
    `display-message -p ${VIEW_PROOF_MISMATCH_SENTINEL}`,
  ];
}

function reconcileCommands(args: {
  viewSessionName: string;
  sourceWindowId: string;
}): readonly TmuxArgvPlan[] {
  const windowTarget = viewWindowTarget(args.viewSessionName, args.sourceWindowId);
  return [
    tmux(["select-window", "-t", windowTarget]),
    tmux(["set-option", "-t", args.viewSessionName, "status", "off"]),
    tmux(["set-option", "-t", args.viewSessionName, "destroy-unattached", "off"]),
  ];
}

export function attachCommand(
  viewSessionName: string,
  viewerMode: TerminalAttachmentViewerMode,
  geometryOwnership: TerminalAttachmentGeometryOwnership,
): TmuxArgvPlan {
  const target = `=${viewSessionName}`;
  // `-E` keeps daemon-client environment values out of the view session by
  // disabling tmux's update-environment behavior during every attachment.
  //
  // `-f ignore-size` makes the view client size-passive (m41 attach-2): tmux
  // excludes an ignore-size client when computing the shared window's size, so
  // this attachment never reflows the origin window while another size owner is
  // present. Read-only's `-r` already implies read-only + ignore-size, which is
  // why a read-only owner is refused at the contract boundary rather than
  // spelled here.
  //
  // A GEOMETRY OWNER drops the flag (m50.2, gap 1). The client then counts in
  // tmux's window-size calculation like any other, and because the view session
  // holds a LINKED window — the same window object the durable session has, not
  // a copy — resizing it there is resizing the origin. The renderer drives that
  // through the attachment's PTY resize path, so the size travels as a SIGWINCH
  // to a real tmux client; nothing here issues `refresh-client -C`.
  if (viewerMode === "read-only") return tmux(["attach-session", "-E", "-r", "-t", target]);
  return geometryOwnership === "owner"
    ? tmux(["attach-session", "-E", "-t", target])
    : tmux(["attach-session", "-E", "-f", "ignore-size", "-t", target]);
}

/**
 * Pure, execution-free plan for one isolated ephemeral view. tmux cannot
 * create an empty session, so the create chain starts one fixed sleeping
 * placeholder, marks the session, links only the authorized durable window,
 * and removes the placeholder. It never creates a session group: a grouped
 * session would expose every source window through next/previous navigation.
 *
 * The linked window's contents and window options are shared with the durable
 * source. This planner therefore mutates session-scoped view state only;
 * especially, read-only setup never writes `window-size` or resizes a window.
 */
export function planGroupedTmuxAttachment(
  input: GroupedTmuxAttachmentPlanInput,
): GroupedTmuxAttachmentPlan {
  const parsed = GroupedTmuxAttachmentPlanInputSchemaZ.parse(input);
  const viewSessionName = groupedTmuxViewSessionName(parsed.attachmentId, parsed.generation);
  const viewMarkerValue = markerValue(parsed.attachmentId, parsed.generation);
  const exactViewTarget = `=${viewSessionName}`;
  const existenceProbe = tmux(["has-session", "-t", exactViewTarget]);
  const ownership: TmuxOutputGate = {
    query: tmux(["show-environment", "-t", exactViewTarget, GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT]),
    expectedStdout: `${GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT}=${viewMarkerValue}`,
  };
  const topology: TmuxOutputGate = {
    query: tmux(["list-windows", "-t", exactViewTarget, "-F", "#{window_id}"]),
    expectedStdout: parsed.source.windowId,
  };
  const reconcile = reconcileCommands({
    viewSessionName,
    sourceWindowId: parsed.source.windowId,
  });
  const attach = attachCommand(viewSessionName, parsed.viewerMode, parsed.geometryOwnership);

  const createArgv = [
    "new-session",
    "-d",
    "-s",
    viewSessionName,
    "-n",
    GROUPED_TMUX_PLACEHOLDER_WINDOW,
    GROUPED_TMUX_PLACEHOLDER_COMMAND,
    ";",
    "set-environment",
    "-t",
    viewSessionName,
    GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT,
    viewMarkerValue,
    ";",
    "set-option",
    "-t",
    viewSessionName,
    "status",
    "off",
    ";",
    "set-option",
    "-t",
    viewSessionName,
    "destroy-unattached",
    "off",
    ";",
    "link-window",
    "-ad",
    "-s",
    `${parsed.source.sessionId}:${parsed.source.windowId}`,
    "-t",
    `${viewSessionName}:`,
    ";",
    ...removePlaceholderArgv(viewSessionName, parsed.source.windowId),
  ];

  return {
    identity: {
      attachmentId: parsed.attachmentId,
      generation: parsed.generation,
      viewSessionName,
      markerEnvironment: GROUPED_TMUX_VIEW_MARKER_ENVIRONMENT,
      markerValue: viewMarkerValue,
      semanticTarget: parsed.target,
      durableSource: {
        sessionId: parsed.source.sessionId,
        windowId: parsed.source.windowId,
        runtimePaneId: parsed.source.runtimePaneId,
      },
    },
    viewerMode: parsed.viewerMode,
    geometryOwnership: parsed.geometryOwnership,
    viewport: parsed.viewport,
    create: {
      absenceProbe: existenceProbe,
      command: tmux(createArgv),
      endEmptyView: tmux(endEmptyViewArgv(viewSessionName, parsed.source.windowId)),
    },
    attach,
    detach: tmux(["detach-client", "-s", exactViewTarget]),
    recover: {
      existenceProbe,
      ownership,
      topology,
      reconcile,
      attach,
    },
    cleanup: {
      ownership,
      command: tmux(["kill-session", "-t", exactViewTarget]),
    },
  };
}
