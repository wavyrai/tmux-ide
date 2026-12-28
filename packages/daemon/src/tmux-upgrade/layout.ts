/**
 * Window layouts across tmux versions (#1138). tmux 3.8 writes
 * `#{window_layout}` as JSON; 3.7 and older read only the text form
 * (`checksum,80x24,0,0{…}`), which 3.8 still reads too.
 */
import { z } from "zod";

type Cell =
  | { t: "p"; w: number; h: number; x: number; y: number; i: number; z?: number }
  | { t: "h" | "v"; w: number; h: number; x: number; y: number; c: Cell[] };

const size = z.number().int().positive();
const offset = z.number().int().nonnegative();
const box = { w: size, h: size, x: offset, y: offset };
const CellSchemaZ: z.ZodType<Cell> = z.lazy(() =>
  z.union([
    z.object({ t: z.literal("p"), ...box, i: offset, z: z.number().optional() }),
    z.object({ t: z.enum(["h", "v"]), ...box, c: z.array(CellSchemaZ).min(1) }),
  ]),
);
const JsonLayoutSchemaZ = z.object({ V: z.literal(2), L: CellSchemaZ });

/** tmux's layout_checksum: a 16-bit rotate-right and add. */
export function layoutChecksum(body: string): string {
  let sum = 0;
  for (const char of body) sum = ((sum >> 1) + ((sum & 1) << 15) + char.charCodeAt(0)) & 0xffff;
  return sum.toString(16).padStart(4, "0");
}

/**
 * PURE: a JSON layout in the text form, or null when it isn't one or the text
 * form can't say the same: a floating pane, or panes numbered in another order
 * than they stand in (the text form gives the panes their places in order).
 */
export function textLayout(layout: string): string | null {
  let root: Cell;
  try {
    root = JsonLayoutSchemaZ.parse(JSON.parse(layout)).L;
  } catch {
    return null;
  }
  let last = -1;
  let faithful = true;
  const write = (cell: Cell): string => {
    const place = `${cell.w}x${cell.h},${cell.x},${cell.y}`;
    if (cell.t === "p") {
      if (cell.z !== undefined || cell.i <= last) faithful = false;
      last = cell.i;
      // tmux skips the pane id when it reads a layout.
      return `${place},${cell.i}`;
    }
    const cells = cell.c.map(write).join(",");
    return cell.t === "h" ? `${place}{${cells}}` : `${place}[${cells}]`;
  };
  const body = write(root);
  return faithful ? `${layoutChecksum(body)},${body}` : null;
}

/** PURE: a layout's geometry in one spelling, for comparing two servers' windows. */
export function layoutGeometry(layout: string): string {
  return (textLayout(layout) ?? layout)
    .replace(/^[0-9a-f]{4},/u, "")
    .replace(/(\d+x\d+,\d+,\d+),\d+/gu, "$1");
}
