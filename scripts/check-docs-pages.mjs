/** Repo gate: every docs page keeps the rules the website's build checks. */
import { fileURLToPath } from "node:url";
import { docsPageProblems, readDocsPages } from "./lib/docs-pages.mjs";

const DIRECTORY = "docs/content/docs";

const pages = readDocsPages(fileURLToPath(new URL(`../${DIRECTORY}`, import.meta.url)));
const problems = docsPageProblems(pages).map((problem) => `${DIRECTORY}/${problem}`);
if (pages.length === 0) problems.push(`${DIRECTORY} has no pages`);

if (problems.length > 0) {
  console.error("The website would not build with these docs pages:");
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log(`Docs pages verified: ${pages.length} descriptions and page titles.`);
