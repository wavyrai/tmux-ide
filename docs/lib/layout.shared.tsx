import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

export const gitConfig = {
  user: "wavyrai",
  repo: "tmux-ide",
  branch: "main",
};

export function baseOptions(): BaseLayoutProps {
  return {
    nav: { title: "tmux-ide docs", url: "/docs" },
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
  };
}
