// What the website requires of each docs page. Its own check runs on the built
// site, after a merge here: a page that breaks a rule stops the site's build,
// and the site keeps serving what it had. These are the rules that depend on
// the pages alone (the site's scripts/check-seo.mjs holds them all).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

export const DESCRIPTION_MAX = 155;
export const TITLE_MAX = 60;
/** The site adds this to every page title but the docs index's own. */
const TITLE_SUFFIX = " | tmux-ide";
const INDEX_TITLE = "tmux-ide documentation";
/** The title of a landing page on the site, which no docs page may compete for. */
const RESERVED_TITLE = /tmux for coding agents/iu;

/**
 * Every rule that `pages` break, each as one line that names the file.
 *
 * @param {readonly { file: string, source: string }[]} pages `file` is relative
 * to the docs content directory.
 * @returns {string[]}
 */
export function docsPageProblems(pages) {
  const problems = [];
  const owners = new Map();
  for (const { file, source } of pages) {
    const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source)?.[1];
    let data;
    try {
      data = block === undefined ? {} : (load(block) ?? {});
    } catch (error) {
      problems.push(`${file}: its frontmatter is not valid YAML: ${error.reason ?? error}`);
      continue;
    }

    const description = typeof data.description === "string" ? data.description : "";
    if (description.length === 0)
      problems.push(`${file}: it has no description (1 to ${DESCRIPTION_MAX} characters)`);
    else if (description.length > DESCRIPTION_MAX)
      problems.push(
        `${file}: its description has ${description.length} characters; the limit is ${DESCRIPTION_MAX}`,
      );

    const own = data.metaTitle ?? data.title;
    if (typeof own !== "string" || own.length === 0) {
      problems.push(`${file}: it has no title`);
      continue;
    }
    const isIndex = /^index\.mdx?$/u.test(file);
    const title = isIndex && data.metaTitle === undefined ? INDEX_TITLE : own + TITLE_SUFFIX;
    if (title.length > TITLE_MAX)
      problems.push(
        `${file}: its page title has ${title.length} characters; the limit is ${TITLE_MAX}: "${title}"`,
      );
    if (title.startsWith("tmux-ide") && title.endsWith(TITLE_SUFFIX))
      problems.push(
        `${file}: its page title names tmux-ide twice: "${title}"; set a metaTitle without it`,
      );
    if (RESERVED_TITLE.test(title))
      problems.push(
        `${file}: its page title uses "tmux for coding agents", a landing page's title`,
      );
    const owner = owners.get(title);
    if (owner) problems.push(`${file}: it has the same page title as ${owner}: "${title}"`);
    else owners.set(title, file);
  }
  return problems;
}

/** The pages under `directory`, at any depth. */
export function readDocsPages(directory) {
  return readdirSync(directory, { recursive: true })
    .map(String)
    .filter((file) => /\.mdx?$/u.test(file))
    .sort()
    .map((file) => ({ file, source: readFileSync(join(directory, file), "utf8") }));
}
