import { source } from "@/lib/source";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/mdx-components";
import type { Metadata } from "next";
import { createRelativeLink } from "fumadocs-ui/mdx";
import { PageActions, RailActions } from "@/components/docs/page-actions";
import { gitConfig } from "@/lib/layout.shared";

// The docs index's frontmatter title is the bare product name; give the
// document a distinct title instead of "tmux-ide | tmux-ide".
const DOCS_INDEX_TITLE = "tmux-ide documentation";

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const actions = {
    // The published page, so the "ask an assistant" links point somewhere it can read.
    pageUrl: `https://tmux-ide.com${page.url}`,
    markdownUrl: `${page.url}.mdx`,
    sourceUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/docs/content/docs/${page.path}`,
  };

  return (
    <DocsPage
      id="main-content"
      tabIndex={-1}
      toc={page.data.toc}
      full={page.data.full}
      tableOfContent={{ footer: <RailActions {...actions} /> }}
      className="docs-article"
    >
      {/* The table-of-contents rail carries the page actions from xl up;
          this compact row stands in when the rail is hidden. */}
      <PageActions {...actions} className={page.data.full ? "" : "xl:hidden"} />
      <DocsTitle className="docs-title">{page.data.title}</DocsTitle>
      {page.data.description ? (
        <DocsDescription className="docs-description mb-0">{page.data.description}</DocsDescription>
      ) : null}
      <hr className="border-fd-border" />
      <DocsBody className="docs-prose">
        <MDX
          components={getMDXComponents({
            // this allows you to link to other pages with relative file paths
            a: createRelativeLink(source, page),
          })}
        />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  return {
    title:
      page.data.metaTitle ??
      (page.url === "/docs" ? { absolute: DOCS_INDEX_TITLE } : page.data.title),
    description: page.data.description,
  };
}
