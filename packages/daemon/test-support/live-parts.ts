import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import seconds from "./live-test-seconds.json" with { type: "json" };

/** A file that isn't on the list, such as a new one. Most live tests are short. */
const SECONDS_OF_OTHERS = 2;

/**
 * Divides files over a number of parts that take about as long as each other:
 * the slowest file first, each to the part with the least work. Every file gets
 * exactly one part, and every machine finds the same division.
 */
export function dividedOver(
  count: number,
  files: readonly string[],
  known: Readonly<Record<string, number>> = seconds,
): string[][] {
  const parts = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  const cost = (file: string) => known[file] ?? SECONDS_OF_OTHERS;
  const slowestFirst = files.toSorted((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1));
  for (const file of slowestFirst) {
    const least = parts.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.files.push(file);
    least.seconds += cost(file);
  }
  return parts.map((part) => part.files);
}

/** `vitest run --shard=2/4` with that division. Vitest's own counts files, not minutes. */
export class LivePartsSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    const path = (file: TestSpecification) => relative(root, file.moduleId);
    const mine = new Set(dividedOver(shard!.count, files.map(path))[shard!.index - 1]);
    return files.filter((file) => mine.has(path(file)));
  }
}
