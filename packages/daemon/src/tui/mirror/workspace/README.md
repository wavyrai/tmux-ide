# Application workspace boundary

M31 turns the mirror TUI into a persistent application workspace. This folder
is the migration boundary between app-owned presentation and runtime adapters.

## Rules

- `.ts` files project immutable view state, geometry, commands, and hit targets.
- `.tsx` files only render those projections with Solid/OpenTUI.
- The root controller remains the single keyboard, pointer-routing, renderer,
  and shutdown owner during the migration.
- This layer does not import tmux mirrors, command-center handlers, filesystem or
  process APIs, or the legacy `app.tsx` root.
- New surfaces get pure model tests plus headless renderer snapshots at `80x24`,
  `120x40`, and `200x60`.

## M31 delivery order

1. Application boundary and shared renderer harness.
2. `PaneFrame` v1 with focus, attention, metadata, and action chrome.
3. Application-owned agent canvas and persistent bottom-dock projection.
4. Named workspace layouts and persisted restore.
5. Keyboard/mouse move, resize, dock, and float interactions.
6. New-pane templates and project lifecycle actions.
7. Command descriptors and a contribution registry.
8. Harness-neutral mission runtime, followed by the native desktop host.

Card 01 is intentionally behavior-neutral: it records the responsive shell
baseline and makes architectural back-edges fail before new window behavior lands.

## WorkbenchShell and bottom dock

`workbench-shell.ts` projects the agent canvas and the application-owned bottom
dock without reading runtime state. The dock exposes Files, Changes, Missions,
and Activity tabs; collapsed, open, and maximized geometry; a separately
preserved preferred open height; effective focus zones; responsive minimums;
and exact tab, action, canvas, and dock-body hit cells.

`workbench-shell.ts` is the single geometry and state projection and
`workbench-controller.ts` the input policy boundary. The app draws no dock; the
website's picture script uses this projection.

`@tmux-ide/presentation/workbench-dock` and `@tmux-ide/presentation/pane-frame`
are the shared presenters with a standard DOM host. Consumers can use
`@tmux-ide/daemon/workbench-dock-web` with
`@tmux-ide/daemon/workbench-dock-web.css`, and `@tmux-ide/daemon/pane-frame-web` with
`@tmux-ide/daemon/pane-frame-web.css`; terminal transport mounts inside the
stable body sentinel and remains outside the frame component.
