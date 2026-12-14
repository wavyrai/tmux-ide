import { getLLMText, source } from "@/lib/source";

// The markdown twin of a docs page (`/docs/<page>.mdx`), as the page actions link it.
export const revalidate = false;

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) return new Response("Page not found\n", { status: 404 });
  return new Response(await getLLMText(page), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}

export function generateStaticParams() {
  return source.generateParams();
}
