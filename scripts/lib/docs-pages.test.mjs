import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { docsPageProblems } from "./docs-pages.mjs";

const page = (file, frontmatter) => ({ file, source: `---\n${frontmatter}\n---\n\nText.\n` });
const described = (length) => `title: Page\ndescription: "${"x".repeat(length)}"`;

test("accepts a good page, at both ends of the description's length", () => {
  assert.deepEqual(docsPageProblems([page("a.mdx", described(1))]), []);
  assert.deepEqual(docsPageProblems([page("a.mdx", described(155))]), []);
});

test("names the file, the length and the limit of a description that is too long", () => {
  assert.deepEqual(docsPageProblems([page("release.mdx", described(156))]), [
    "release.mdx: its description has 156 characters; the limit is 155",
  ]);
});

test("refuses a page without a description", () => {
  const missing = ["a.mdx: it has no description (1 to 155 characters)"];
  assert.deepEqual(docsPageProblems([page("a.mdx", "title: Page")]), missing);
  assert.deepEqual(docsPageProblems([page("a.mdx", described(0))]), missing);
  assert.deepEqual(docsPageProblems([{ file: "a.mdx", source: "No frontmatter." }]), [
    ...missing,
    "a.mdx: it has no title",
  ]);
});

test("counts what the reader sees, not the YAML around it", () => {
  // Folded over two lines and with an escaped quote: 155 characters.
  const folded = `title: Page\ndescription: "\\"${"x".repeat(76)}\n  ${"y".repeat(77)}"`;
  assert.deepEqual(docsPageProblems([page("a.mdx", folded)]), []);
  assert.match(docsPageProblems([page("a.mdx", 'title: "open')])[0], /^a\.mdx: .*not valid YAML/u);
});

test("measures the page title with what the site adds, and prefers metaTitle", () => {
  const titled = (title) => page("a.mdx", `${title}\ndescription: Words.`);
  assert.deepEqual(docsPageProblems([titled(`title: ${"t".repeat(49)}`)]), []);
  assert.match(
    docsPageProblems([titled(`title: ${"t".repeat(50)}`)])[0],
    /^a\.mdx: its page title has 61 characters; the limit is 60/u,
  );
  assert.deepEqual(docsPageProblems([titled(`title: ${"t".repeat(50)}\nmetaTitle: Short`)]), []);
});

test("refuses a title used twice, the brand twice, and the landing page's title", () => {
  const titled = (file, title) => page(file, `title: ${title}\ndescription: Words.`);
  assert.deepEqual(docsPageProblems([titled("a.mdx", "Same"), titled("b.mdx", "Same")]), [
    'b.mdx: it has the same page title as a.mdx: "Same | tmux-ide"',
  ]);
  assert.match(docsPageProblems([titled("a.mdx", "tmux-ide 3")])[0], /names tmux-ide twice/u);
  assert.match(docsPageProblems([titled("a.mdx", "Tmux for coding agents")])[0], /landing page/u);
  // The site gives the index page its own title.
  assert.deepEqual(docsPageProblems([titled("index.mdx", "tmux-ide")]), []);
});

test("the command fails for a page in a folder, and passes once it is right", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tmux-ide-docs-pages-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = fileURLToPath(new URL("../..", import.meta.url));
  mkdirSync(join(root, "scripts/lib"), { recursive: true });
  mkdirSync(join(root, "docs/content/docs/guides"), { recursive: true });
  for (const file of ["scripts/check-docs-pages.mjs", "scripts/lib/docs-pages.mjs"])
    cpSync(join(repository, file), join(root, file));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"));
  const file = "docs/content/docs/guides/long.mdx";
  const run = (length) => {
    writeFileSync(join(root, file), page(file, described(length)).source);
    return spawnSync(process.execPath, [join(root, "scripts/check-docs-pages.mjs")], {
      encoding: "utf8",
    });
  };
  const refused = run(181);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`${file}: its description has 181 characters`, "u"));
  const accepted = run(100);
  assert.equal(accepted.status, 0, accepted.stderr);
});
