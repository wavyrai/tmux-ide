/**
 * What workspace promotion reads from tmux: the options it stamps, the listing
 * formats and their strict parsers, and the errors a refused promotion carries.
 */
import { TMUX_INVENTORY_OUTPUT_BYTES } from "./workspace-pane-creation.ts";

// The durable fleet-enrollment stamp is read as part of the exact session
// inventory, but it is not an admission prerequisite: an owner-authenticated
// workspace.promote request is itself the explicit intent to open an ordinary
// live session. Promotion publishes the stamp only after the terminal inventory
// is proven, immediately before registry admission. The promotion marker is
// DELIBERATELY distinct from the m32 open marker so a promoted session is a
// separate provenance.
export const ADOPTED_OPTION = "@tmux_ide_adopted";
export const SESSION_PROMOTED_MARKER_OPTION = "@tmux_ide_workspace_promoted_v1";
export const SESSION_WORKSPACE_OPTION = "@tmux_ide_workspace_name";
export const SESSION_OPERATION_OPTION = "@tmux_ide_workspace_promote_operation";
export const SEMANTIC_PANE_OPTION = "@tmux_ide_pane_id";
export const SEMANTIC_WINDOW_OPTION = "@tmux_ide_window_id";

// Distinctive multi-char field/line delimiters — collision-resistant against
// arbitrary pane paths, window names and user-controlled `@agent_*` values,
// matching the fleet-discovery idiom. A value carrying a newline splits into a
// line without the trailing sentinel; the parser drops it, which surfaces as an
// honest verification failure rather than a silently unstamped pane.
const FIELD = "|tmux-ide-promote-field-v1|";
const SENTINEL = "tmux-ide-promote-v1";

export const SESSION_FORMAT = [
  "#{session_name}",
  "#{session_id}",
  "#{session_path}",
  `#{${ADOPTED_OPTION}}`,
  SENTINEL,
].join(FIELD);

export const PANE_SCAN_FORMAT = [
  "#{session_id}",
  "#{window_id}",
  "#{window_name}",
  "#{window_panes}",
  "#{session_windows}",
  "#{pane_id}",
  "#{pane_active}",
  "#{pane_current_path}",
  "#{pane_current_command}",
  `#{${SEMANTIC_PANE_OPTION}}`,
  `#{${SEMANTIC_WINDOW_OPTION}}`,
  "#{@ide_type}",
  "#{@ide_role}",
  "#{@ide_name}",
  "#{@agent_state}",
  "#{@agent_status_text}",
  "#{@agent_display_name}",
  SENTINEL,
].join(FIELD);

export const PANE_VERIFY_FORMAT = [
  "#{session_id}",
  "#{window_id}",
  "#{window_name}",
  "#{window_panes}",
  "#{session_windows}",
  "#{pane_id}",
  `#{${SEMANTIC_PANE_OPTION}}`,
  `#{${SEMANTIC_WINDOW_OPTION}}`,
  "#{window_index}",
  SENTINEL,
].join(FIELD);

export type WorkspacePromotionErrorCode =
  | "daemon_instance_mismatch"
  | "session_not_found"
  | "session_not_adopted"
  | "session_internal"
  | "workspace_conflict"
  | "stamp_failed"
  | "promotion_verification_failed"
  | "operation_conflict"
  | "operation_capacity";

const ERROR_MESSAGES: Readonly<Record<WorkspacePromotionErrorCode, string>> = {
  daemon_instance_mismatch: "The daemon generation changed before the session was promoted.",
  session_not_found: "No live fleet session matches the requested session identity.",
  session_not_adopted: "The requested session is not adopted and cannot be promoted.",
  session_internal: "Internal tmux-ide sessions cannot be promoted.",
  workspace_conflict: "The derived workspace identity is already owned by another session.",
  stamp_failed: "tmux could not durably stamp the session for promotion.",
  promotion_verification_failed: "The promoted session did not pass admission verification.",
  operation_conflict: "The operation id was already used for another promotion intent.",
  operation_capacity: "The daemon has reached its bounded workspace-promote operation capacity.",
};

export class WorkspacePromotionError extends Error {
  readonly code: WorkspacePromotionErrorCode;
  readonly context: Readonly<Record<string, string>>;

  constructor(
    code: WorkspacePromotionErrorCode,
    context: Readonly<Record<string, string>> = {},
    cause?: unknown,
  ) {
    super(ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
    this.name = "WorkspacePromotionError";
    this.code = code;
    this.context = Object.freeze({ ...context });
  }
}

export interface SessionRecord {
  readonly sessionName: string;
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly adopted: boolean;
}

export interface ScanPane {
  readonly sessionId: string;
  readonly windowId: string;
  readonly paneId: string;
  readonly active: boolean;
  readonly currentPath: string;
  readonly currentCommand: string;
  readonly semanticPaneId: string;
  readonly semanticWindowId: string;
  readonly ideType: string;
  readonly ideRole: string;
  readonly ideName: string;
  readonly agentStateRaw: string;
  readonly agentStatusTextRaw: string;
  readonly agentDisplayNameRaw: string;
}

export interface VerifyPane {
  readonly windowIndex: number;
  readonly sessionId: string;
  readonly windowId: string;
  readonly windowName: string;
  readonly windowPaneCount: number;
  readonly sessionWindowCount: number;
  readonly paneId: string;
  readonly semanticPaneId: string;
  readonly semanticWindowId: string;
}

export function boundedTmuxOutput(value: string): string {
  if (value.includes("\0") || Buffer.byteLength(value, "utf8") > TMUX_INVENTORY_OUTPUT_BYTES) {
    throw new WorkspacePromotionError("promotion_verification_failed", {
      reason: "invalid_tmux_output",
    });
  }
  return value.replace(/(?:\r?\n)+$/u, "");
}

function positiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseSessionRecords(output: string): SessionRecord[] {
  const normalized = boundedTmuxOutput(output);
  if (!normalized) return [];
  const records: SessionRecord[] = [];
  for (const line of normalized.split("\n")) {
    const fields = line.split(FIELD);
    if (fields.length !== 5 || fields[4] !== SENTINEL || !/^\$[0-9]+$/u.test(fields[1]!)) {
      continue;
    }
    records.push({
      sessionName: fields[0]!,
      sessionId: fields[1]!,
      sessionPath: fields[2]!,
      adopted: fields[3] === "1",
    });
  }
  return records;
}

export function parseScanPanes(output: string): ScanPane[] {
  const normalized = boundedTmuxOutput(output);
  if (!normalized) return [];
  const panes: ScanPane[] = [];
  for (const line of normalized.split("\n")) {
    const fields = line.split(FIELD);
    if (
      fields.length !== 18 ||
      fields[17] !== SENTINEL ||
      !/^\$[0-9]+$/u.test(fields[0]!) ||
      !/^@[0-9]+$/u.test(fields[1]!) ||
      !/^%[0-9]+$/u.test(fields[5]!)
    ) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "invalid_tmux_pane_inventory",
      });
    }
    panes.push({
      sessionId: fields[0]!,
      windowId: fields[1]!,
      paneId: fields[5]!,
      active: fields[6] === "1",
      currentPath: fields[7]!,
      currentCommand: fields[8]!,
      semanticPaneId: fields[9]!,
      semanticWindowId: fields[10]!,
      ideType: fields[11]!,
      ideRole: fields[12]!,
      ideName: fields[13]!,
      agentStateRaw: fields[14]!,
      agentStatusTextRaw: fields[15]!,
      agentDisplayNameRaw: fields[16]!,
    });
  }
  return panes;
}

export function parseVerifyPanes(output: string): VerifyPane[] {
  const normalized = boundedTmuxOutput(output);
  if (!normalized) return [];
  const panes: VerifyPane[] = [];
  for (const line of normalized.split("\n")) {
    const fields = line.split(FIELD);
    const windowPaneCount = positiveInteger(fields[3] ?? "");
    const sessionWindowCount = positiveInteger(fields[4] ?? "");
    if (
      fields.length !== 10 ||
      fields[9] !== SENTINEL ||
      !/^(0|[1-9][0-9]*)$/u.test(fields[8]!) ||
      !Number.isSafeInteger(Number(fields[8])) ||
      !/^\$[0-9]+$/u.test(fields[0]!) ||
      !/^@[0-9]+$/u.test(fields[1]!) ||
      !/^%[0-9]+$/u.test(fields[5]!) ||
      windowPaneCount === null ||
      sessionWindowCount === null
    ) {
      throw new WorkspacePromotionError("promotion_verification_failed", {
        reason: "invalid_tmux_pane_inventory",
      });
    }
    panes.push({
      sessionId: fields[0]!,
      windowId: fields[1]!,
      windowName: fields[2]!,
      windowPaneCount,
      sessionWindowCount,
      paneId: fields[5]!,
      semanticPaneId: fields[6]!,
      semanticWindowId: fields[7]!,
      windowIndex: Number(fields[8]),
    });
  }
  return panes;
}
