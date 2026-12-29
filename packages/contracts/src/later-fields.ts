import type { z } from "zod";

interface LaterField {
  readonly path: readonly PropertyKey[];
  readonly key: string;
}

/**
 * Stays exact: a field in what says which daemon or server this is may tell
 * two of them apart, and one in `authority` may change who owns the input.
 */
const EXACT: ReadonlySet<PropertyKey> = new Set(["daemon", "server", "authority"]);

/**
 * Reads what a daemon that may be newer sends (#1190): a field this version
 * does not know is left out, anything else is refused as before. Never for
 * what a client sends, where a field left out could change what is done.
 */
export function readIgnoringLaterFields<T>(
  schema: z.ZodType<T>,
  value: unknown,
): z.ZodSafeParseResult<T> {
  const read = schema.safeParse(value);
  if (read.success) return read;
  const later = laterFields(read.error.issues, []);
  if (!later) return read;
  const known = structuredClone(value);
  for (const { path, key } of later) {
    const holder = path.reduce<unknown>(
      (at, step) => (at as Record<PropertyKey, unknown>)[step],
      known,
    );
    delete (holder as Record<string, unknown>)[key];
  }
  return schema.safeParse(known);
}

/** The same for a caller that lets an unreadable answer throw. */
export function parseIgnoringLaterFields<T>(schema: z.ZodType<T>, value: unknown): T {
  const read = readIgnoringLaterFields(schema, value);
  if (!read.success) throw read.error;
  return read.data;
}

/** The fields to leave out, or null when something else is wrong as well. */
function laterFields(
  issues: readonly z.core.$ZodIssue[],
  base: readonly PropertyKey[],
): LaterField[] | null {
  const found: LaterField[] = [];
  for (const issue of issues) {
    const path = [...base, ...issue.path];
    if (path.some((key) => EXACT.has(key))) return null;
    if (issue.code === "unrecognized_keys") {
      found.push(...issue.keys.map((key) => ({ path, key })));
      continue;
    }
    if (issue.code !== "invalid_union") return null;
    // The choice that knows most of the fields is the one that was meant.
    const [choice] = issue.errors
      .map((errors) => laterFields(errors, path))
      .filter((fields) => fields !== null)
      .sort((a, b) => a.length - b.length);
    if (!choice) return null;
    found.push(...choice);
  }
  return found;
}
