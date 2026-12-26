/**
 * The sessions one inventory read asks for: the `-t` target, or every id in
 * the filter of a read shared by several sessions.
 */
export function sessionsOfPaneRead(argv: readonly string[]): readonly string[] {
  if (!argv.includes("-a")) return [argv[argv.indexOf("-t") + 1]!];
  const ids = /\(([0-9|]+)\)/u.exec(argv[argv.indexOf("-f") + 1]!)![1]!;
  return ids.split("|").map((id) => `$${id}`);
}

/** Answers an inventory read from a fake that knows each session's own rows. */
export function paneReadOf(
  argv: readonly string[],
  rowsOf: (sessionId: string) => string | undefined,
): string {
  return sessionsOfPaneRead(argv)
    .map((id) => rowsOf(id)?.replace(/\n+$/u, "") ?? "")
    .filter(Boolean)
    .map((rows) => `${rows}\n`)
    .join("");
}
