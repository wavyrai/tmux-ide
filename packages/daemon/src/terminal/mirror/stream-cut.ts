/**
 * tmux's current state at an exact place in the control stream, without
 * pausing the pane (#1000 follow-up).
 *
 * tmux parses a pane's output before it queues it for a control client, so
 * when it runs a command the grid holds every byte queued so far. The reply
 * waits behind that output, from every pane. It can also wait for a sibling
 * pane's older output while newer output of this pane overtakes it (TM02).
 * That cannot have happened when the last output before the reply was this
 * pane's own, or when this pane sent nothing after the command was written:
 * then the reply marks the place exactly. Otherwise the cut is refused and the
 * caller asks again.
 *
 * Checked against tmux 3.7 and 3.8a (control.c, control_write_pending) and by
 * terminal-replica-catchup-live.test.ts. Pausing instead would lose output: tmux discards
 * what it has not sent yet when a pane pauses.
 */
import type { MirrorPaneEvent } from "./events.ts";
import { PaneFeed } from "./pane-feed.ts";
import type { NativeGridCapture } from "./native-grid-capture.ts";

type Event<Type extends MirrorPaneEvent["type"]> = Extract<MirrorPaneEvent, { type: Type }>;

export interface MirrorStreamCut {
  readonly reset: Event<"reset">;
  readonly seed: Event<"seed">;
  readonly cursor: Event<"cursor">;
  /** Tab stops; null when this tmux does not report them. */
  readonly tabs: readonly number[] | null;
  readonly synchronizedOutput: boolean;
  /** The most history rows the capture could hold; tmux may have more. */
  readonly historyRows: number;
}

const orUnknown = (field: string) => `#{?#{==:#{${field}},},unknown,#{${field}}}`;
/** Follows the recovery probe's fields in the same reply line. */
export const STREAM_CUT_PROBE_SUFFIX = `|${orUnknown("synchronized_output_flag")}|${orUnknown("pane_tabs")}`;

/** The output of one channel, as far as placing a reply in it needs. */
export class OutputOrder {
  #last: string | null = null;
  readonly #counts = new Map<string, number>();

  output(pane: string): void {
    this.#last = pane;
    this.#counts.set(pane, (this.#counts.get(pane) ?? 0) + 1);
  }

  forget(pane: string): void {
    this.#counts.delete(pane);
  }

  count(pane: string): number {
    return this.#counts.get(pane) ?? 0;
  }

  /** Whether a reply read now marks this pane's place; `sent` is the count when asked. */
  exact(pane: string, sent: number): boolean {
    return this.#last === pane || this.count(pane) === sent;
  }
}

/** Null when a reply is malformed. */
export function readStreamCut(
  capture: { lines: readonly string[] } | { native: NativeGridCapture },
  probe: string,
  historyRows: number,
): MirrorStreamCut | null {
  const [fields, sync, tabs] = probe.split("|");
  if (fields === undefined || sync === undefined || tabs === undefined) return null;
  const feed = new PaneFeed();
  const epoch = feed.beginReseed();
  if ("native" in capture) feed.captureNativeReply(epoch, capture.native);
  else feed.captureReply(epoch, capture.lines);
  const [reset, seed, cursor] = feed.cursorReply(epoch, fields);
  if (reset?.type !== "reset" || seed?.type !== "seed" || cursor?.type !== "cursor") return null;
  if (cursor.y >= reset.rows) return null;
  return {
    reset,
    seed,
    cursor,
    tabs: /^[0-9]+(?:,[0-9]+)*$/u.test(tabs) ? tabs.split(",").map(Number) : null,
    synchronizedOutput: sync === "1",
    historyRows,
  };
}
