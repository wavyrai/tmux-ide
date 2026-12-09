import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";

import { CopyAgentPrompt } from "@/components/copy-agent-prompt";
import { CommandEntry } from "@/components/docs/command-entry";
import { InstallCard, InstallCards } from "@/components/docs/install-cards";
import { AgentDetectionFigure, AgentTeamsTree } from "@/components/figures/figures";

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    CopyAgentPrompt,
    InstallCards,
    InstallCard,
    CommandEntry,
    // Figures for docs pages: static fleet trees, numbered within the page.
    AgentTeamsFigure: AgentTeamsTree,
    AgentDetectionFigure,
    ...components,
  };
}
