# Docs

This folder holds the tmux-ide documentation and a small app to preview it.

- `content/docs/`: the docs pages and release notes, as MDX. The sidebar order
  and its groups (Start, Use, Customize, Automate, Reference) are in
  `content/docs/meta.json`. Release notes are not listed there: the sidebar
  links to the changelog, and each release page keeps its URL. A page's
  `icon:` frontmatter names an icon key that tmux-ide.com draws; this preview
  app shows no icons.
- `public/install.sh` and `public/install-native-alpha.sh`: the installers
  served at `tmux-ide.com/install.sh` and `tmux-ide.com/install-native-alpha.sh`.
  Release PRs update the pins in them.
- `public/tui-demo.svg` and `public/tui-demo-light.svg`: the animated app demo
  that the root README and the demo page show.
- `adr/`, `contributing/`, `guides/`, `product/`: repo docs for contributors.
  The website does not serve them.

tmux-ide.com is built outside this repo. Each website build pulls
`content/docs`, the installers and a few root files from this repo's `main`,
so a merged docs change ships on the next website build. The website renders
the pages in its own design; the preview app here is for checking content.

## Preview the docs

```bash
pnpm install --frozen-lockfile
pnpm docs          # dev server at http://localhost:3000/docs
pnpm docs:build    # production build of the preview app
```

The preview app is a minimal Fumadocs site:

| Path                      | What it is                                                                       |
| ------------------------- | -------------------------------------------------------------------------------- |
| `app/docs`                | The docs layout and pages                                                        |
| `app/llms.mdx`            | The markdown twin of each page (`/docs/<page>.mdx`)                              |
| `app/api/search/route.ts` | Search                                                                           |
| `source.config.ts`        | Frontmatter schema and MDX options                                               |
| `lib/source.ts`           | The content source, and the MDX-to-markdown conversion                           |
| `mdx-components.tsx`      | The components pages can use (`CopyAgentPrompt`, the figures, the install cards) |
| `components/`             | Those components, the page actions and the icon sprite                           |

Third-party icons and marks in `components/` and `public/marks/` are listed in
`THIRD_PARTY_NOTICES.md`.
