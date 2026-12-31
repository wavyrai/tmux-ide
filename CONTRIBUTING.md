# Contributing

tmux-ide is open source under the MIT license. This guide covers local setup,
the checks every pull request must pass, and how to work on the docs and demo.
The website version is [Contributing to tmux-ide](https://tmux-ide.com/docs/contributing).

## Setup

```bash
git clone https://github.com/wavyrai/tmux-ide
cd tmux-ide
```

Requirements:

- Node.js 24 or newer; use the same executable and ABI for installation, builds and tests
- The pnpm version pinned in `packageManager` and Bun version in `.bun-version`
- Native compiler prerequisites and the pinned, patched tmux bundle for TUI and installed-runtime checks (see the worktree guide below)

Install dependencies:

```bash
pnpm install --frozen-lockfile
```

## Development workflow

Follow the [isolated worktree quickstart](docs/guides/development-worktrees.md) to run two branches with separate daemons, tmux servers, state and builds. It covers native setup, rebuild/apply, logs, stop/reset and the Docker/SSH workflow.

The [development-instance architecture contract](docs/development-instances.md) explains ownership and recovery. Durable worktree instances, the production daemon and disposable test fixtures have separate lifetimes.

Main commands:

```bash
pnpm test
pnpm docs:build
pnpm check
```

`pnpm check` is the main contributor gate: workspace lint/format/types, package and runtime tests, docs, packing, installed-runtime qualification and native/desktop smoke checks. `pnpm release:opentui:check` separately qualifies the terminal release artifacts and installed journey. Keep both results tied to the exact candidate commit.

`npm publish` is guarded by `prepublishOnly`, which runs `pnpm release:opentui:check` and `scripts/prepublish-opentui-check.mjs`, not the broad `pnpm check` gate. Follow [RELEASE.md](RELEASE.md) for the terminal release checklist. Deferred web/desktop checks remain independent CI signals.

Consult the [native and dependency maintenance inventory](patches/README.md) before changing OpenTUI, bundled tmux or terminal parser inputs. It records pins, patches, regression evidence and upgrade/removal conditions.

See [isolated development CI](scripts/development-ci.md) for scoped lanes,
resource bounds and evidence requirements.

## Testing notes

- `pnpm test` runs the selected workspace package test suites, including daemon unit/live tests.
- `pnpm test:tui-renderer` and `pnpm test:tmux-bridge` run the Bun suites; `pnpm test:scripts` runs the tests beside the packages.
- `pnpm check:test-gates` fails when no gate runs a test file.
- `pnpm typecheck:workspace` checks package types; `pnpm build` bundles the CLI.
- Live tests require their declared tmux/native prerequisites; a skipped platform case is not a qualification pass.
- The daemon's live tests run on the tmux we ship: this checkout's own build in `packages/daemon/dist/native/tmux`. The first and the last line of a run name the version. `TMUX_IDE_LIVE_TMUX=/path/to/tmux` or `=stock` chooses another one. A build of ours from other sources than this checkout's `native/tmux/provenance.json` is refused; build it again with `scripts/build-bundled-tmux.mjs`.
- CI runs the live tests on several machines, one part on each and one file at a time. `vitest run --config vitest.live.config.ts --shard=1/4` runs such a part here. A new live test gets a part by itself. When it takes more than about 5 seconds in CI, add it to `packages/daemon/test-support/live-test-seconds.json`, so that the parts keep taking about as long as each other. The check "CLI checks (Node 24)" fails when a live test file ran in no part or in two, or when one of the jobs before it didn't succeed. A file that takes more than 10 minutes ends its part, and the log names it with the processes that ran.
- `pnpm --dir packages/daemon run test:live-stock` runs the live tests that depend on tmux's own behavior on an upstream tmux. CI does this with 3.8a.
- The live tests of `servers upgrade` need both: ours, and an upstream one to move from (`TMUX_IDE_TEST_STOCK_TMUX`, else the first on PATH). Without both they are skipped; in CI they fail.
- `src/lib/old-tmux-on-path-live.test.ts` runs the commands with a real tmux from before 3.6 on the PATH while our server runs. Name one in `TMUX_IDE_TEST_OLD_TMUX`, else the first on PATH is tried. When that one is not older than 3.6 the test is skipped and the log says why; in CI, which builds 3.4, it fails.
- `pnpm docs:build` builds the docs preview app.

Run a focused Vitest test from its owning package so that its configuration and
runner exclusions apply. An unconfigured repository-root `vitest` search can
collect ignored historical copies under `plans/` or worktrees.

```bash
# Daemon unit test, using the daemon's Vitest configuration
pnpm --dir packages/daemon exec vitest run src/terminal/mirror/session-channel.test.ts
# Real-process daemon tests use the separate, serial live lane
pnpm --dir packages/daemon exec vitest run --config vitest.live.config.ts src/lib/__tests__/installed-daemon-upgrade-live.test.ts
# Gallery fixtures use Bun and the production OpenTUI preload
pnpm typecheck:tui-gallery
pnpm test:tui-gallery
```

Keep a fixture with the owner it exercises: daemon renderer fixtures and preloads
live in `packages/daemon/test-support`, shared package tests stay in that package,
and installed-product fixture helpers live in `scripts/lib`. Renderer tests must
not replace real-process ownership or installed-tarball qualification. Preserve the
package-specific Vitest include/exclude lists when adding a suite; Bun renderer
tests and real-process live tests have different runtime requirements.

An end-to-end script that is not a Vitest or Bun test must run behind the same tmux
guard as the tests. It keeps every tmux call away from your own server, and fails when
a call names no private one:

```sh
node packages/daemon/test-support/with-tmux-guard.ts <command> [arguments]
```

A probe of the daemon that runs outside Vitest and without that guard may reach tmux
only with `-S` and a path in a temporary folder of its own; give the daemon that path
in `TMUX_IDE_TMUX_SOCKET_PATH`. Setting `TMUX_TMPDIR` is not enough: the daemon's
runner drops it, so a named or default socket is one in your own `/tmp/tmux-<uid>`.

For a manual smoke test, prepare the patched native bundle and pinned Bun using
the worktree guide, then create a named development instance:

```bash
pnpm --silent dev:instance rebuild --name smoke --bun /absolute/path/to/pinned/bun --json
pnpm --silent dev:instance up --name smoke --json
pnpm dev:instance app --name smoke
```

Inspect that same instance from another shell in the same worktree:

```bash
pnpm --silent dev:instance status --name smoke --json
pnpm --silent dev:instance diagnostics --name smoke --json
```

Closing the app preserves the instance and pane work. When its test processes
are no longer needed, `pnpm --silent dev:instance down --name smoke --json`
stops that instance, including its pane commands. Use an unused instance name
for disposable smoke work; commands with that name select the same durable
instance within this worktree.

## Docs and demo

- The docs pages live in `docs/content/docs`. tmux-ide.com builds them from
  this repo's `main`, so a merged docs change ships on the next website build.
- `pnpm docs` serves a local preview of the docs at `http://localhost:3000/docs`;
  `pnpm docs:build` builds it. Follow [the writing guide](docs/contributing/writing-guide.md)
  and keep [the product-truth ledger](docs/contributing/product-truth-ledger.md) current.
- `pnpm gallery:tui` opens real app components over fixture data, without
  touching your daemon or tmux sessions. See
  [the gallery guide](scripts/tui-gallery/README.md).

## Pull requests

- Keep behavior changes covered by tests.
- Update README and docs when the CLI contract changes.
- Keep `CHANGELOG.md` changes under `Unreleased` until the release is actually cut.
- Prefer focused PRs over large mixed changes.
- Run `pnpm check` before opening or updating a PR.

### CI on a branch older than a local action

Two jobs test the exact commit at the head of your branch, not the merge with
`main`: "OpenTUI package qualification (Linux)" and "Scoped Linux installed
package and SSH contracts". The workflow file still comes from the merge, so
when `main` gains a step that uses a new action under `.github/actions/`, a
branch made before that action existed fails in those jobs with:

```text
Can't find 'action.yml', 'action.yaml' or 'Dockerfile' under '…/.github/actions/<name>'.
Did you forget to run actions/checkout before running your local action?
```

The cure is to merge `main` into the branch (do not rebase a branch that is in
review) and push. `.github/actions/apt-dns-fallback` was added on 11 Nov 2026,
so every branch older than that needs this once.
