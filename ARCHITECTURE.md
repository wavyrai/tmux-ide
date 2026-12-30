# tmux-ide architecture

tmux-ide 2.9 is an OpenTUI client for ordinary tmux sessions. tmux remains the
source of truth for processes, PTYs, windows, panes, layout, and persistence.
The app adds a visual shell, mouse and keyboard controls, agent awareness, and
safe terminal mirroring.

The current product surface is deliberately narrow:

- Home
- Terminals
- session, window, and pane controls
- agent discovery and status
- the minimal command palette

The native GPUI client is a separately distributed public macOS alpha; it is not
part of the universal CLI/npm package. The former Solid/Electron clients have
been retired. Shared daemon,
private tmux fleet, process ownership, and retirement fixtures live in
`scripts/lib/product-fixtures`, independent of renderer packages.
The separate experimental React workspace client and its Electron launch variants
have been retired; shared contracts and native ownership checks remain supported.

## Runtime shape

```mermaid
flowchart LR
  tmux["tmux server\nPTYs · panes · windows · layout"]
  daemon["tmux-ide daemon\ndiscovery · authority · agent state"]
  client["daemon client\ngeneration-bound semantic state"]
  fast["terminal fast lane\nANSI/cell snapshots"]
  tui["OpenTUI app\nHome · Terminals"]

  tmux <--> daemon
  daemon --> client
  daemon --> fast
  client --> tui
  fast --> tui
  tui -->|typed commands and input| daemon
```

The semantic path describes sessions, windows, panes, focus, and agent state.
The terminal fast lane carries terminal presentation without waking or rebuilding
the whole Solid application tree for every output burst.

## Ownership rules

### tmux owns terminal truth

tmux-ide never replaces tmux's PTY or multiplexer responsibilities. Closing the
visual client must not destroy a user's tmux session. Sessions remain attachable
with normal tmux tooling and work over SSH.

### The daemon owns authority

The daemon is the only boundary that mutates or observes live tmux state for the
application. Render components do not execute layout, selection, resize, or
lifecycle commands directly. The sole renderer-local tmux exception is host
clipboard policy in `host-local-tmux-adapter.ts`.

### One generation is active

Connections are prepared as candidates, then atomically promoted. A stale
generation cannot publish terminal state into the active workspace. Replacement
keeps the last coherent terminal presentation resident until its successor is
ready.

### One application input ingress

`application-root-v2.tsx` owns exactly one OpenTUI keyboard listener and one
paste listener. Components register semantic keyboard routes through
`ui/keyboard-router.tsx`; they do not create global stdin listeners. Pointer
handlers remain local to the component that owns the visible hit target.

### One semantic design system

All application chrome consumes semantic roles projected by `theme.ts`.
Components must not embed dark/light colors. Mirrored terminal cells are
application-owned output and keep the colors emitted by the program running in
the pane; switching the app theme does not recolor terminal applications.

## Production boot graph

The production OpenTUI path begins at:

1. `packages/daemon/src/tui/mirror/app.tsx`
2. `packages/daemon/src/tui/mirror/runtime/application-entry.ts`
3. `packages/daemon/src/tui/mirror/runtime/application-root-v2.tsx`

The root composes:

- `application-bootstrap.ts` for renderer startup
- `application-lifecycle.ts` for shutdown and cleanup
- `open-tui-generation-host.ts` for authority generations
- `terminal-fast-lane-renderer-adapter.ts` for terminal publications
- `pane-scoped-terminal-surface.tsx` for retained pane rendering
- `application-shell-view.tsx` for pure shell composition
- `ui/` for semantic primitives
- `workspace/` for pane and window presentation

`packages/daemon/test-support/opentui-production-root-manifest.ts` defines the
review roots and retired module boundaries. `production-data-path.test.ts`
walks the local import graph and rejects parallel authority stacks, raw chrome
colors, duplicate input listeners, and direct renderer-side tmux mutation.

## Repository packages

- `packages/contracts` — shared wire schemas and domain types
- `packages/core` — reusable application/domain logic
- `packages/daemon` — daemon, command center, tmux integration, and OpenTUI app
- `packages/daemon-client` — typed client for daemon resources and actions
- `packages/presentation` — renderer-neutral pane and workspace presentation models
- `packages/sdk` — public programmatic API
- `packages/tmux-bridge` — tmux protocol/process integration
- `docs/` — user documentation, the installers and a docs-only preview app

The SDK shares HTTP/retry behavior through the exported
`@tmux-ide/daemon-client/owner-action-client` and `automation-client` subpaths.
It may not import the client package root or other client implementations.
These Web-platform-only transports are build-time SDK dependencies. The SDK
bundles private workspace code and declarations; `test:pack` verifies the actual
tarball with an isolated Node consumer, strict TypeScript and a browser bundle.
Automation execution retries carry the same daemon-minted handle. Expiry or
uncertainty never triggers a new reservation or a direct tmux fallback.

## Where runtime changes belong

Several entry points share the same owners. Keep their distinct lifecycle contracts
when consolidating code; their filenames alone do not establish duplication.

| Concern                                    | Owner and boundary                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical daemon discovery and replacement | `lib/canonical-daemon.ts` validates the owner record; `lib/canonical-daemon-bootstrap.ts` authenticates identity, checks tmux intent and coordinates startup/replacement through the shipped CLI.                                                                                                           |
| Daemon composition                         | `lib/daemon-embed.ts` composes the shared server for standalone and embedded consumers. `lib/embedded-daemon-lifecycle.ts` owns embedded lifetime; it is not a second discovery protocol.                                                                                                                   |
| Remote connection                          | `lib/ssh-daemon-transport.ts` discovers and authenticates the remote owner and owns the tunnel. `lib/remote-daemon-lifecycle.ts` starts a remote daemon only for an explicit action; reconnect must not silently install or start one. Both use `lib/remote-tmux-command.ts` for the remote CLI invocation. |
| Workspace configuration                    | `lib/project-resolver.ts` discovers the project; `lib/workspace-config-loader.ts` loads and validates the effective workspace file. `lib/legacy-config-adapter.ts` and `lib/legacy-config-migration.ts` retain the supported `ide.yml` boundary.                                                            |
| Terminal geometry and delivery             | `terminal/mirror/session-channel.ts` reconciles tmux inventory and ordered notifications. Native capture and replica owners consume its qualified authority; renderers must not repair stale geometry by issuing their own tmux commands.                                                                   |
| Renderer integration                       | `tui/mirror/runtime/` binds generation-bound clients, input and terminal delivery. Shared models belong in `core` or `presentation`; visible components belong in `ui/` or `workspace/`.                                                                                                                    |

Paths in this table are relative to `packages/daemon/src`. Package import direction
is enforced by `eslint.config.js`; the production-root graph test provides the
stricter TUI boundary. `scripts/architecture-debt-inventory.mjs` inventories retained
direct tmux, PTY and compatibility uses against `scripts/architecture-debt-budget.json`.
These are migration candidates, not permission to remove public CLI or desktop
qualification behavior. Trace callers and characterize behavior before moving an
owner; splitting a large composition module by line count is not a release goal.

## Public daemon boundary

The command center exposes a reusable protocol:

```text
GET  /api/sessions
GET  /api/project/:name
GET  /api/project/:name/panes
GET  /api/events
POST /api/v2/capabilities
WS   /ws/events
WS   /v2/terminal/pane-streams/redeem
```

`/ws/events` carries daemon events. Terminal output and input use pane streams,
described below.

The first message of `/ws/events`, `hello`, lists the sessions. **An empty list
can also mean "not known yet"**: when tmux doesn't answer within half a second,
the daemon sends the message without them, and `sessions.changed` as soon as
tmux does answer. With `mode=semantic` the list is always empty. When tmux can't
be asked, `/api/sessions` and the project requests answer 503 with the code
`tmux-unavailable`, never an empty list, and `/api/events` waits.

**Between versions.** An app and the daemon on another machine are often not
the same version, so each side keeps to one rule:

- **The sender is exact.** A daemon sends exactly the agreed fields, and a new
  field or value only to a client that said it knows it, because the versions
  already installed refuse the whole message over it. In an answer to an action
  that would hide what was done: `tmux-ide` 2.9.38 refuses the answer, and Mac
  app 0.1.30 says "Couldn't create the session", although it exists. A client
  asks for a new field in the address, as with `?version=2`, because the daemons
  already installed refuse an unknown field in the body.
- **The reader is lenient.** It ignores a field it does not know, and gives a
  value it does not know a sensible meaning, never more access than it says. A
  row it cannot read is left out of the list and logged, and such a list never
  proves that no server runs. TypeScript keeps a server in an unknown state as
  `unknown`; neither side acts on it, and the terminal interface then starts a
  session only on a server that it names. A refused terminal with an unknown code
  gives a general reason, and the code goes to the logs.
- **Answers to actions** are read the same way: an extra field is dropped and
  goes to no log or file. It may only add information. Anything that changes
  what was done needs a new `outcome`, and an unknown `outcome` stays uncertain,
  because an action with an unknown result must never be repeated.
  A new session carries the id of its request in its tmux environment, which
  tmux sets as it makes the session. So the same request finds it after a lost
  answer, a restart of the daemon or another name, and makes no second one. A
  session that is restored after a crash of tmux no longer has it.
  One refusal says that the request made no session: status 422 with
  `folder-unavailable`. After any other error, also a 404 or 409, that isn't
  known, and the Mac app sends only the same request again, to the same server.
  Daemons up to 2.9.38 have no such answer: a folder that is gone gives a 503,
  as does a tmux that doesn't answer.
- **Exact on both sides** stay what a client sends, tickets, identity, sizes
  and limits, terminal contents, input rights, image data, and in an answer to
  an action the ids, the server and the `outcome`. Each of those places says why
  in the code.
- **The saved-machines file** keeps the fields a writer does not know. A field
  that decides which machine a route reaches raises the file's `version`: an
  older version then refuses the list and leaves the file as it is.

The example messages of a later daemon are in
`packages/contracts/fixtures/from-the-future`. The Rust and the TypeScript tests
read the same ones, and a new set of values in the contracts needs one.
A `messages` entry there also holds the message of today. The daemon's tests
compare it with what the daemon sends, so a changed message needs a changed
example, and then the Rust tests show what the app does with it. `values` lists
every fixed value that a schema allows in such a message, also the ones the app
would refuse if it did not know them, and `mayBe` the fields that may be absent
or null. The Rust tests try them all. The examples that scripts write for the Rust
tests alone are made again by `pnpm test:scripts`, which names the script to run
when one is old.

A future web client should consume this boundary. It must not introduce a second
tmux authority or duplicate the OpenTUI runtime inside the website.

## Pane streams: how the Mac app shows terminals

One WebSocket carries all panes of one session, or of one window when the
session has too many panes. The wire schemas are in
`packages/contracts/src/pane-stream.ts` and `terminal-delivery.ts`. The daemon
side is `terminal/pane-stream/` and
`terminal/session-runtime/terminal-delivery-hub.ts` under
`packages/daemon/src`. The app side is the Rust crate
`apps/tmux-gpui/upstream/crates/herdr-client`.

Opening a stream takes these steps:

1. **Capabilities.** The app asks `POST /api/v2/capabilities?manyPane=1` (with
   `nativeSurfaces=1` too for the local daemon). It keeps the answer for as long
   as that daemon instance runs, so over SSH the first open after a daemon start
   costs one extra request. If the
   request fails, the app opens without capability 126 and asks again next time.
2. **Attach.** `POST /api/v1/tmux-servers/:serverId/:generation/sessions/:liveSessionId/attach`
   opens the session, returns its panes and issues a one-use ticket. When the
   answer has no ticket, the app asks for one with `.../pane-streams/issue`. The
   request offers capability numbers, and the daemon acts only on those.
3. **Upgrade.** The app redeems the ticket on the pane-stream WebSocket. Over SSH
   it dials the forwarded port and checks the daemon's identity on that socket
   while step 2 is still running.

Each pane then gets a full state (a seed) and patches after it. The app
acknowledges each one.

**Capability 126, many-pane mode.** The app offers 126 to every daemon that
advertises it. There is no setting. With 126:

- Each pane is in one of three states. A pane on screen is `visible` and live.
  Up to four panes that were on screen most recently are `background` (warm) and
  updated at most every 250 ms. Every other pane is `hidden`: the daemon sends
  nothing for it, and seeds it when its window is first shown.
- Opening a session loads only the window on screen. Choosing a pane of another
  window opens a new stream for that window. The first visit waits for its
  panes to load. A later visit resumes from the states the app still holds.
  Until the new window is there, the app keeps the old one on screen, read-only,
  for at most 2 s, and shows the chosen pane as selected. A failure shows at once.
- A window that is shown again inside an open stream waits for its current
  content. The app keeps the previous window up for at most 150 ms.
- A patch may move rows up (a scroll) instead of sending every row again.
- A pane that fails sends `pane-fault`. Its header shows a note, and the other
  panes keep running.
- Going to Home keeps the socket for 60 s with every pane hidden, so Back needs
  no request. After a lost connection, the app names the states it still holds
  (for up to 60 s), and the daemon sends only what changed.

**Older versions.** A daemon that predates 126 does not advertise it and refuses
unknown stream fields, so the app sends it neither the number nor the `manyPane`
field. An older app never asks, and the daemon then serves every pane as visible
until told otherwise. This older path stays for one release after the release
that ships 126. A native surface source, which watches a single pane, does not
offer 126.

**Compression.** Only streams over SSH are compressed. The app asks with the
upgrade header `X-Tmux-Ide-Compression: deflate-v1`. A daemon that answers with
the same header sends every data message as one binary frame: a kind byte, then
the body. `terminal/pane-stream/pane-stream-compression.ts` defines the format.
An older daemon gives no answer and streams plainly. Local streams never ask.

`apps/tmux-gpui/bridge/performance/README.md` describes the benchmark for this
protocol.

## Configuration

The app is configless by default and discovers existing sessions. An optional
`.tmux-ide/workspace.yml` describes a launch layout. `WorkspaceConfigV1` may
carry future-facing harness, agent, and mission data, but mission runtime wiring
is not a current surface. Legacy `team`, `role`, `task`, `sidebar`, and
`orchestrator` fields must not be reintroduced.

## Release invariants

Before publishing:

```bash
pnpm check
pnpm release:opentui:check
pnpm pack:check
pnpm test:pack-installed
```

The release is not ready when any of these are true:

- a fresh packed install cannot open a newly created local tmux session;
- terminal content vanishes during resize, reconnect, window switching, or idle;
- application chrome mixes semantic themes after a live theme change;
- more than one production keyboard or paste listener exists;
- a retired root, authority, adapter, or web-demo path is reachable or packaged;
- the docs claim a surface that the published product does not ship.

## Adding features

Keep new work behind the existing ownership boundaries:

1. define or extend a typed contract;
2. implement daemon authority and tests;
3. project state through the daemon client;
4. render with semantic UI primitives;
5. route keyboard behavior through the root keyboard owner;
6. add a packed-product or deterministic renderer journey;
7. update user docs only when the feature is in the release product.

Do not create a second application root, terminal replica, workspace authority,
or browser-only version of the TUI.

## Native GPUI alpha

`apps/tmux-gpui/` contains the pinned Herdr GPUI source baseline and native
client implementation. It is part of this repository, outside npm publication.
Its Rust, bridge and packaged-app gates are separate from the terminal release
gate; changes to shared daemon, contracts or tmux ownership still require terminal
qualification. The native app reuses the upstream painter, and its Rust client
(`herdr-client`) speaks the pane-stream protocol above.
Its theme picker shares the TUI's named preset catalog and palette projection.
The daemon remains authoritative. Native alpha 0.1.0 build 2026101406 is publicly
distributed for Apple Silicon with Developer ID signing and Apple notarization.
This does not establish full TUI parity or production stability: a fresh second-Mac
installation and two-distinct-version rollback remain unqualified. The native
app declares macOS 14.2 minimum; the qualified CLI 2.9.5 plus native setup requires
macOS 26 or later. See `apps/tmux-gpui/README.md`, its validation evidence and
`docs/content/docs/native-alpha.mdx` for exact scope.
