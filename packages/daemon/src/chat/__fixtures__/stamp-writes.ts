/** The option writes in one numbered stamp, each as its argv, without the number itself. */
export function stampWrites(args: readonly string[]): string[][] {
  if (args[0] !== "if-shell") return [];
  const words = (text: string) =>
    [...text.matchAll(/'((?:[^']|'\\'')*)'/gu)].map((match) => match[1]!.replaceAll("'\\''", "'"));
  return args[5]!.split(" ; ").map(words).slice(0, -1);
}
