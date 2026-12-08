import type { ReactNode } from "react";

/**
 * Getting started's install cards (content/docs/getting-started.mdx). This
 * app renders each card's title and text as written. tmux-ide.com renders the
 * same MDX with its own components, which add the Mac app's Download button
 * and the platform icons from the site's build data.
 */
export function InstallCards({ children }: { children: ReactNode }) {
  return <div className="my-6 grid gap-3">{children}</div>;
}

export function InstallCard({
  title,
  children,
}: {
  platform: "mac-app" | "cli" | "linux";
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-fd-border bg-fd-card px-5 py-4">
      <p className="my-0 font-semibold text-fd-foreground">{title}</p>
      <div className="text-fd-muted-foreground [&>*:last-child]:mb-0">{children}</div>
    </div>
  );
}
