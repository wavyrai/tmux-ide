/**
 * What a process did so far, from its `/proc/<pid>/stat` on Linux. A shell at its
 * prompt does nothing, so this stays the same, while `ps` shows only whole seconds
 * of CPU time there. It is the page faults and CPU time of proc(5), fields 10 to
 * 17: each child that ended has added its own.
 */
export function workInStat(stat: string): string {
  // The program's name comes before the last ")", and can have spaces.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields.slice(7, 15).join(" ");
}
