import type { ReactNode } from "react";

/**
 * One entry of the CLI reference (content/docs/commands.mdx): a closed
 * <details> with the command's signature as its heading. This app renders the
 * signature and text as written. tmux-ide.com renders the same MDX with its
 * own component, which adds the anchor link and the signature's styling.
 */
export function CommandEntry({
  signature,
  id,
  children,
}: {
  signature: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <details id={id} className="my-2 border-b border-fd-border py-2">
      <summary className="cursor-pointer">
        <h3 className="my-0! inline font-mono text-sm font-normal">
          <code>{signature}</code>
        </h3>
      </summary>
      <div className="pt-2 [&>*:last-child]:mb-0">{children}</div>
    </details>
  );
}
