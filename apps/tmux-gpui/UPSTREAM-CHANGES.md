# Changes from the pinned upstream revision

- Kitty graphics: `tmux_snapshot/kitty_graphics.rs` assembles bridge image
  chunk lines into a bounded LRU and maps publication `graphics` placements onto
  the existing painter graphics scene (`terminal_painter/images.rs` decodes and
  paints). `browser.rs` accepts chunk lines beside publications and a
  `kitty-missing` command; `decode.rs` still rejects replica placements;
  `herdr-client` `SurfaceImages` gains `insert`/`remove` for incrementally
  arriving images; `terminal_painter.rs` gains a test-only `painted_images()`
  accessor. Kitty placeholder cells paint blank in `decode.rs`; deflated
  `rgba-zlib`/`rgb-zlib` images are inflated with the existing `flate2`
  dependency; placements keyed by program image swap in redraws without a
  publication. See `KITTY-GRAPHICS.md`.

- Native terminal web links: `tmux_snapshot/terminal_links.rs` reuses Herdr
  `terminal::link_at` HTTP(S) parsing and validation. Cmd/Ctrl-click resolves only
  the exact painted selected pane; canonical copy-region wrapping joins complete
  logical lines without crossing panes or guessing clipped continuations.
  It opens via GPUI without rearming terminal input or sending daemon commands.
  Ordinary/Shift selection remains unchanged; OSC 8 transport is not added.

- Alpha polish (2026-10-14): Home/Terminals share the native titlebar beside
  the macOS traffic lights, using Herdr titlebar move/double-click behavior and
  existing SVG assets. Follow-up styling directly adapts Herdr `window/tab_strip.rs`
  full-height cells, one-pixel dividers, primary wash and `text_on` contrast.
  Home/Terminals remain fixed destinations. Interactive tabs and sidebar toggle stop drag propagation;
  retained session and daemon-owned tmux window strips remain separate.
  Selected sidebar rows use measured, one-time reveal inspired by Herdr sidebar
  scrolling, while manual scrolling and keyboard navigation retain ownership.
  Font controls reuse shared size bounds, corner tokens and the check SVG;
  redundant preference writes/geometry resets are suppressed.
  Upstream reference refreshed separately to `01fd228fd03365abf5924dee8ebc1dbb9ba50825`;
  this is a targeted adaptation, not a bulk replacement of the pinned derivative.

- `tmux_snapshot/home/filters.rs` reuses Herdr SearchInput for bounded local
  agent name/session search and All/Working/Needs attention filters. Published
  roster identities, availability, coverage and selection fences stay authoritative.
  `composition.rs` excludes Home from deferred AppKit terminal composition cleanup
  so roster updates cannot discard search input composition.

- `tmux_snapshot/picker/commands.rs` adds the initial native F5 command vocabulary
  (Home, sessions, appearance and refresh), reusing the existing Herdr SearchInput
  adapter and tmux action owners. Terminal key forwarding yields F5 to the shell;
  request fences and popup/composition ownership remain in the existing picker.
  This is a partial command menu, not full TUI palette parity.

- `tmux_snapshot/controls.rs` introduces shared native icon-and-label tabs using
  existing theme colors and the attributed Herdr terminal SVG. `workspace_chrome.rs`
  uses them for app navigation and tmux window tabs. `icons.rs` registers the new
  tmux-ide-authored `assets/icons/tmux-home.svg`; upstream provenance is unchanged.
  The dedicated preview installs the asset source. SVGs receive explicit semantic
  foreground colors because GPUI does not paint an SVG without its own color.
  Shared icon buttons now render sidebar switch/theme/refresh controls with hints;
  their existing action listeners and ownership checks are retained.

- `upstream/crates/tmux-ide-gpui/src/main.rs`: thin upstream-reference entry.
  Its original module composition and preview interception moved to new `lib.rs`.
- `upstream/crates/tmux-ide-gpui/Cargo.toml`: adds the dedicated `tmux-ide-gpui`
  binary as the package default run target. New `src/tmux_main.rs` and `src/tmux_cli.rs` dispatch exclusively to
  preview modes, never normal Herdr startup. New `tests/tmux_cli.rs` checks
  executable argument rejection, product identity and offline validation.
- `upstream/crates/tmux-ide-gpui/src/tmux_snapshot.rs` and `tmux_snapshot/`: new
  bounded JSON decoder, read-only window, latest-frame mailbox and regression tests.
  `bridge/` outside upstream owns the local TypeScript daemon connection.
- New `tmux_snapshot/browser.rs`, `browser_ui.rs` and `browser_tests.rs` add
  bounded native catalog/selection transport, sidebar and stale-request tests.
  `tmux_cli.rs` exposes `--tmux-browser-stdio`; the shared preview view composes it.
- `tmux_snapshot/input_gate.rs` and `input_interruption_tests.rs` add local
  interruption/re-arm behavior and deterministic native input regressions. The
  view, composition handler and browser UI share the gate; no daemon authority
  or upstream terminal protocol is changed.
- `upstream/crates/tmux-ide-gpui/src/terminal.rs`: makes the existing
  `WheelRemainder` and its `add` method crate-visible for native tmux scroll
  handling. The accumulation behavior is unchanged.
- `tmux_snapshot/pane_chrome.rs` and `hit_regions.rs` add a display-only selected
  title and separator accents. Geometry excludes all pane content and nondefault
  blank cells; the existing terminal painter and daemon grid remain unchanged.
- `tmux_snapshot/shell.rs` and `shell_tests.rs` adapt the existing native
  titlebar/frame, pure theme and UI font defaults for the tmux browser. The
  browser uses compact navigation and bounded labels; upstream daemon bootstrap
  and integration actions are not invoked. Native appearance qualification is
  recorded separately in `VALIDATION.md`.
- `tmux_snapshot/picker.rs` and its tests adapt Herdr's native SearchInput and
  bounded fuzzy-search pattern to daemon session/pane IDs. Terminal input is
  excluded while the picker owns focus; publication/current-target checks remain
  at the tmux boundary. `search_input.rs` adds an opt-in byte limit for this
  picker while preserving existing default behavior; new limit tests cover it.
- `tmux_snapshot/sidebar.rs` and its tests group verified choices by session/window
  identity. The browser nests panes beneath the selected session, reuses Herdr
  `sidebar::label_text` for labels, and fences row callbacks against the current
  request and catalog. The existing theme and compact row styling are retained;
  this does not import HerdrWindow or its backend actions.
- `tmux_snapshot/terminal_font.rs` and `picker/fonts.rs` reuse Herdr's
  `FontConfig`, installed font discovery and symbol fallback resolution for
  tmux-only family/size preferences. Renderer, selection, IME, wheel and resize
  geometry consume the same metrics. Preferences are stored separately from
  Herdr configuration; asynchronous saves invalidate stale native geometry.
- `tmux_snapshot/appearance.rs` validates optional tmux bridge appearance data;
  shell, browser, search and the existing painter share its applied colors.
  The theme picker reuses SearchInput and theme-aware UI primitives, while
  persistence and palette resolution use tmux-ide contracts/config. Native
  system appearance notifications use GPUI observers and the existing bounded
  bridge channel; no Herdr settings or updater identity is inherited.
- No upstream dependencies, lockfile, painter or Herdr wire protocol changed.
  The tmux preview bridge adds optional appearance publications and theme/host
  appearance commands; terminal protocol and authority are unchanged.

The sidebar row presentation additionally adapts the selected-row typography in
`sidebar/row.rs::row_text` and hover-fill treatment from `sidebar/layout.rs`.
It retains `sidebar::label_text`, with a bounded marker gutter and label area;
window headings stay inert and selection continues through the tmux identity fence.

The window chrome is Bezel's (card #668): `bezel_ui::window::frame`, Bezel's title
bar band, and the palette's behind-window blur, applied by the tmux-only
`chrome.rs` owner. That owner keeps only the Reduce Transparency / Increase
Contrast gate and its accessibility observer from the earlier `glass.rs`, whose
`NSGlassEffectView` sibling is gone. Terminal panes stay opaque.

The tmux-only divider gesture model adds fenced, release-time pane resizing,
status-row-aware geometry, stale/focus cancellation and an input-interruption
latch. It calls the existing tmux-ide daemon action through the JSON helper;
Herdr's wire protocol and terminal painter remain unchanged. Exact targeting of
ambiguous deeper nested boundaries is deferred.

The original hashes remain in `upstream-provenance.json`; do not regenerate
that manifest to hide downstream changes. All other upstream files must match.

`tmux_snapshot/pane_actions.rs` adapts Herdr’s pane-menu captured-target pattern,
hover rows and native SearchInput into a tmux-only Rename/Zoom/Restore and Split right/down menu. The
overlay preserves terminal geometry, validates the bridge capability and isolates
composition/terminal input. It uses the existing tmux daemon actions rather than
Herdr RPC. No Zed source was copied for this slice; its popover example served
as an additional reference for layering.

- `scripts/sign-preview-app.mjs` outside the vendored tree adapts the signing
  sequence from pinned Herdr `scripts/release/sign-macos.sh`: private copy, nested
  signing, notarization, stapling and verification. It uses tmux-ide identities,
  explicit Node entitlement policy and the existing strict archive format; no
  Herdr endpoint, credential import, universal build or DMG configuration is used.

- Native fleet preference controls add optional strict metadata and explicit
  favorite/collapse commands in the tmux-only browser boundary. Home cards reuse
  existing GPUI hover, tooltip, theme and chevron assets; new
  `assets/icons/fleet-star.svg` and `fleet-star-filled.svg` were initially original
  tmux-ide vector artwork and are now Heroicons assets (see below). `icons.rs` embeds these assets. Preference state and persistence
  remain owned by the existing local tmux-ide daemon resource. No Herdr protocol,
  dependency versions, upstream source hashes or terminal painter are changed.

- Native polish replaces 19 shared interface SVG filenames with unchanged
  Heroicons assets from tailwindlabs/heroicons commit
  `616b7a4dbbf3d011760af8066262cd5c6b3868f3`. Exact mappings and SHA-256 values
  are retained in `upstream/assets/icons/heroicons-provenance.json`; the MIT
  license is in `LICENSE-heroicons` beside it. Shared filenames also affect
  imported menu/settings/review glyphs. Agent brand artwork is unchanged.
  The app assembler includes the license and provenance in Resources.
- Home fleet layout uses explicit machine/server/session hierarchy and shared
  connection controls. Default native chrome uses neutral backgrounds and
  selection fills; shared tabs no longer use colored underline/divider styling.
  Terminal cell colors and custom preset values remain canonical. Source and
  package checks do not substitute for native visual qualification.
- Shared titlebar spacing now follows native full-screen state: the leading
  traffic-light reservation is removed in full screen and restored on exit.
  Native-picker decoration uses the shared subtle separator and neutral active
  fill; the applied theme icon has an explicit tint required by GPUI SVG paint.

- The tmux-ide saved-machine editor uses dialog-local focus handles to include
  Save and Cancel/Done in forward and reverse Tab navigation. Footer activation
  reuses GPUI key-up clicks with captured form/request identity; submitted Save
  leaves focus on Cancel. Terminal key routing and daemon mutation guards remain
  at their existing owners.

- The native tmux shell binds Control-Command-F to Herdr’s existing window-only
  fullscreen action, including when terminal or picker inputs have focus. It does
  not import the Herdr terminal/session keymap or change daemon authority.

- The tmux shell uses one rectangular native AppKit glass view beneath the full
  viewport and one root tint for continuous header/sidebar chrome. Navigation
  bands inherit that material; the former rounded sidebar outline and corner
  cutouts are removed. The rounded opaque workspace sits inside an 8px gutter,
  with window/pane headers and a rectangular terminal canvas inset far enough
  to avoid its corner silhouette. Home uses the same content treatment. The
  shared navigation-header wrapper accepts a fill override; other Herdr
  titlebar renderers keep their existing backgrounds. Accessibility and
  unsupported-platform fallback remains opaque, using the same chrome color.

- Saved-machine removal reuses the editor's dialog-local focus pattern for
  Remove and Cancel/Done. Forward/reverse Tab and GPUI key-up activation retain
  captured form/request identity; a submitted removal keeps Cancel reachable.
  Registry revision/profile checks and the daemon mutation path are unchanged.

- The Add-machine form reuses the saved-machine editor/removal dialog focus
  pattern for its SSH target, Cancel and Save footer. GPUI key-up callbacks
  retain form/request identity and composition guards. SSH validation and the
  existing daemon connection path are unchanged.

- Saved-machine removal feedback distinguishes an actually pending registry
  operation from an unconfirmed result. The latter directs users to Cancel and
  refresh; an uncorrelated registry error is not presented as proof that this
  removal failed. Confirmed absence and existing mutation/admission guards are
  unchanged.

- Home/Terminals titlebar tabs use the shared control corner radius and a compact
  height within the existing titlebar. Inactive tabs inherit the continuous
  chrome instead of painting a separate surface, including on hover. Only the
  selected tab receives a theme-derived highlight. Navigation and drag-region ownership are unchanged.

- Selecting another pane of the painted window keeps that window's frame and
  moves pane chrome to the clicked pane immediately; input stays gated until the
  bridge publishes the new request. Selections outside the painted window still
  clear and reload.

- Bridge snapshots are kept as raw JSON (`serde_json` `raw_value`) and decoded
  once into the painter frame and pointer modes, instead of a value tree that
  was re-serialized and decoded again.

- A divider drag draws its pointer target boundary locally and preserves the
  terminal grid during motion. Begin captures the fenced target; release sends
  one final boundary through the existing canonical-settlement protocol.
  Cancellation and unchanged final boundaries do not mutate terminal geometry.
  Same-window pane navigation carries its exact fitted viewport forward rather
  than sending another fit solely because the navigation request changed.

- Whole-window viewport fits retain one latest grid and physical cell size,
  settling after 150 ms without geometry changes (the existing sibling window
  policy). Initial fits remain immediate. The existing browser tick wakes the
  final paint, so idle terminal output does not leave a resize pending. Focus,
  navigation and invalid geometry discard pending fits. Keyboard input continues
  to address the canonical pane while old content is clipped at its actual cell
  size; pointer/copy hit testing uses the painted frame rather than speculative
  scaled cells.

- The browser transport negotiates bounded run-length snapshots and incremental
  rows, including binary cell records and raw image chunks. Native decoding
  validates the complete frame before changing its baseline; sequence gaps
  request an explicit full snapshot. Delta application precedes display-mailbox
  coalescing so dropping an intermediate paint cannot break the next delta.
  Legacy JSON remains available for callers without negotiated capabilities.

- Incomplete image assemblies share a 64 MiB reservation limit in addition to
  their existing count limit. Replacing or retiring an assembly releases its
  reservation; completed image-cache limits remain separate.

## Application crate rename (2026-10-27)

The tmux-ide application package and Rust namespace are now `tmux-ide-gpui` /
`tmux_ide_gpui`; its source directory moved to `upstream/crates/tmux-ide-gpui`.
The retained upstream reference executable remains explicitly named `herdr-gpui`.
The client/protocol crate names, upstream repository attribution, licenses, and
immutable `upstream-provenance.json` hashes are unchanged. For provenance lookup,
map the new crate directory back to `crates/herdr-gpui` in the original manifest.
Native build receipts, assembly notices, preview scripts, Cargo selectors and
CI paths now reference the renamed application crate.

- Plugin commands (#748): F5 → "Plugin commands…" opens a new picker mode
  (`tmux_snapshot/picker/plugins.rs`) listing the plugin half of the local
  daemon's command catalog. A command with parameters becomes a step-by-step
  form in the same picker; a dangerous command always ends with an explicit
  "Cancel" / "Run …" step, Cancel selected. Invokes carry the focused
  session's name and, when the app has one, the focused pane's tmux id.
  `herdr-client` gains `tmux_daemon/plugin_commands.rs` (catalog, invoke and
  param-options requests over the existing owner credential, with the same
  origin, record and proof checks as the other resource requests; plugin text
  is bounded and stripped of control, format and line/paragraph separator
  characters). Hooks in existing files only: `picker.rs` (mode, target, rows,
  choose), `picker/commands.rs` (the F5 row), `picker/render.rs` (mode and
  status-row semantics), `tmux_snapshot.rs` (remember an explicit daemon
  record), `tmux_daemon/mod.rs` (module and exports). The picker's key handler
  moved unchanged from `picker.rs` to `picker/keys.rs` (for the 1000-line
  limit), where a held Return is now ignored.

## Quiet pane header (#746, 2026-11-09)

`tmux_snapshot/pane_chrome.rs` and `pane_chrome/buttons.rs` replace the header's
overflow (…) button with split right and split down beside zoom and close. A
narrow pane drops the splits first. A right-click on a pane's title opens the pane
menu the overflow button used to open. `icons.rs` registers the tmux-ide-authored
`assets/icons/split-down.svg` (`split.svg` turned a quarter); upstream provenance is
unchanged.

## Sidebar by project (#746, 2026-11-09)

`tmux_snapshot/sidebar.rs`, `sidebar/hierarchy.rs` and the new `sidebar/panes.rs` and
`sidebar/pane_row.rs` turn the session list into project headings. The open session
lists its panes (window subheadings when there is more than one window), each with a
kind icon (`pane_chrome/agent_icon.rs` `kind`), its agent's state and a pane menu.
Machine, server and collapse rows, the Agents section and the titlebar window tabs
(`workspace_chrome.rs`) are removed; `tab_scroll.rs` and `controls::image_tab` went
with the tabs. `browser::Choice` carries the daemon's `displayNameSource`. `icons.rs`
registers the tmux-ide-authored `assets/icons/neovim.svg`, a generic editor mark;
upstream provenance is unchanged.

The top row (`workspace_chrome.rs`) holds the sidebar's controls over the sidebar:
show/hide, search and New session; Home is the sidebar's first row. The titlebar
New window button, `create_window_from_strip`, the queue-error helper it used and
the titlebar tab controls are removed; New Window stays in the menu bar (Cmd-T).
Sidebar rows carry accessibility roles, labels and selection.

## Spacing names and their check (#1027, 2026-12-24)

`src/lattice.rs` holds the app's seven spacing values. Its test, `lattice/check.rs`,
reads the app's source and fails on a padding, margin or gap that isn't one of them.
`lattice/unmoved.txt` lists what isn't moved yet. `proc-macro2`, already in the build
for every derive, becomes a test dependency to read Rust tokens. No screen changes.
