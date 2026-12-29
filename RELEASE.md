# OpenTUI 2.9 release checklist

## Scope

The CLI/npm release ships the OpenTUI Home and Terminals path. The former web
and Electron clients are retired. The public native GPUI macOS alpha is a
separate distribution and must not be included in the universal npm package.
Its standalone UI gates do not replace terminal qualification when shared
daemon, contracts, observers or tmux ownership code changes.

## Preflight

1. Confirm the intended version in `package.json` and the npm dist-tag.
2. Update `CHANGELOG.md` with only behavior that is in the release cut.
3. Confirm `git status --short` contains only intentional changes.
4. Confirm no retired OpenTUI root or parallel session authority is reachable.
5. For a new major version, widen `SETUP_CLI` in
   `apps/tmux-gpui/upstream/crates/herdr-client/src/tmux_daemon/local_setup.rs`
   and `SETUP_CLI_BELOW` in `apps/tmux-gpui/bridge/local-setup.ts`, after
   checking the CLI's `--version` line and `update --daemon --json` reply. Until
   then the Mac app's Home can't set up that CLI, and the test
   `the_cli_version_this_repository_releases_can_be_set_up` fails. A new minor
   needs no change there. But every 2.x CLI must keep the `--version` line, the
   command `update --daemon --json` itself and its reply, because installed apps
   use them. They ignore only extra fields in the reply. An unknown option is
   ignored, so a CLI without `--daemon` would run a normal update instead.

## Canonical verification

```bash
pnpm release:opentui:check
pnpm docs:build
git diff --check
```

To qualify the native scroll renderer used by release binaries, set
`TMUX_IDE_PACK_RELEASE_SCROLL_MANIFEST` to the absolute path of its qualified
`release-manifest.json` when running the focused gate or `pnpm test:pack-installed`.
The installed-package journey forwards this manifest to the existing build
verifier, checks that it stays unchanged during the build, and requires matching
renderer provenance. Without this selector, the journey tests the stock renderer.

The focused gate must prove:

- lint, format, and daemon typecheck;
- Home and Terminals renderer behavior;
- one root-owned keyboard ingress;
- clean first run with no existing daemon or tmux server;
- session creation, pane input, split, resize, window switching, and agent
  navigation;
- quiet-pane retention, daemon replacement, and detachable reattachment;
- npm package contents and an isolated packed-install user journey.

## Manual test drive

From a clean checkout build:

```bash
pnpm build:cli
pnpm build:tui
./bin/cli.js app
```

Exercise a shell, a full-screen agent, a truecolor program, pane splitting,
resizing, light/dark switching, closing and reopening the viewer, and one daemon
replacement. Confirm that terminal content remains visible and tmux sessions
survive viewer shutdown.

## Publish

1. Commit the release changes and merge the reviewed branch to `main` after its required checks pass.
2. Push the matching `vX.Y.Z` tag at that commit. The release workflows build and qualify the three supported bundled tmux/TUI platforms (macOS Apple Silicon, Linux x64 and Linux ARM64; Intel macOS is unsupported as of 2.9.6).
3. Let the Release workflow publish npm through its trusted-publishing environment. It verifies matching runtime assets and provenance before publishing; do not publish a second copy manually.
4. Stable versions use npm `latest`; prereleases use `beta`. Verify the matching GitHub release notes and assets.

For installer or native packaging changes, first run `release.yml` with
`qualification_only=true`. Test `docs/public/install.sh` in an isolated HOME and
prefix, including an upgrade and failed-download recovery. `pnpm test:installer`
covers staged activation and failure preservation without touching real daemons.

The native matrix also runs `node scripts/qualify-daemon-service.mjs <receipt.json>`
against a packed candidate. It requires an available non-root launchd GUI or
systemd user manager, installs into a temporary HOME, and verifies service
installation, restart, removal, and preservation of an existing private tmux pane.
It also atomically switches a stable launcher to a second copy of the packed
candidate, verifies the restarted daemon's actual entry path, interrupts a restart
after an intentionally failing launcher runs, and restores the working launcher
to verify recovery. Activation alone must leave the current daemon running;
cancellation and startup failure must retain service ownership and the pane PID.
The receipt records before/after source identity, tracked and untracked changes,
artifact hashes, recovery results, and cleanup; source drift, missing manager
access, or unverified cleanup fails qualification. Run `pnpm build:cli` and build
the current platform's bundled tmux first. This check covers service launcher
activation, not the installer's download/verification transaction or compatibility
between different product versions. CI enables lingering only for its disposable
Linux runner.

The Linux service qualification also starts a private transient systemd unit
without a supervisor reservation. It runs current CLI code with deliberately
older version metadata, then verifies that repeated public daemon-update attempts
refuse retirement while preserving its PID, record and existing tmux pane. It
stops the exact unit and verifies owner/record removal before the registered
service journey. This proves real-manager ownership protection, not backward
compatibility with a historical published binary.

Qualification-only dispatches additionally run
`node scripts/qualify-installer-service.mjs <new-evidence-directory>` on all three supported
platforms. This uses the reviewed installer in an isolated HOME and a prefix
containing spaces, with only `/usr/bin:/bin` on the installer's PATH. Apple Silicon
uses published `2.9.0-beta.50` → `2.9.2` for cross-version coverage. The older
package lacks native bundles for the other three platforms; those use two real
`2.9.2` installations and additionally verify that attempting beta.50 fails
without changing the active installation or daemon. The packed candidate controls
the private service through its public CLI. The journey covers first install,
upgrade without implicit daemon replacement, required installed doctor checks,
failed-version preservation, explicit manager restart, rollback, roll-forward,
service removal and uninstall while preserving the original tmux pane. After
service removal it provisions the packed candidate into the managed layout and
runs its public `update --json` command: failed script download must preserve the
active release, successful update must retain rollback, and rollback must restore
the candidate CLI byte-for-byte. Only the canonical installer URL is substituted
with the reviewed script; runtime downloads remain real. This verifies the update
command, not live website deployment or a fresh candidate installation. Receipts
distinguish the candidate controller from downloaded published runtimes and
record source, artifact, process and cleanup identities. Receipts explicitly mark
whether cross-version coverage was exercised. Same-version reinstall coverage
cannot close the cross-version requirement on Linux or Intel Mac. Neither
journey substitutes for installing the unpublished candidate or running its TUI.
It requires network access and an existing user manager, and never changes
production services or login lingering.

## Post-release

1. Install from npm in an empty user environment.
2. Run `tmux-ide doctor --json` and `tmux-ide app`.
3. Verify the npm page, GitHub assets, docs site, and retry path:
   `tmux-ide update --tui-binary`.
4. For a stable release, check that the "Bump Homebrew tap" job is green. It
   fails when `TAP_PUSH_TOKEN` is missing or expired; the npm release is
   already out by then. Fix the secret (`packaging/homebrew/README.md`) and
   re-run that job.

## Separate native alpha distribution

Native alpha 0.1.0 build 2026101406 is publicly signed and notarized for Apple
Silicon. Its compatibility qualification uses CLI/daemon 2.9.5; a forthcoming
CLI release must be qualified independently before updating that compatibility
claim. Do not infer native release readiness from an npm release, or vice versa.

Follow `apps/tmux-gpui/README.md`, `apps/tmux-gpui/SIGNING.md` and the native
workflow for Rust, bridge, exact packaged-app and signing checks. Preserve the
embedded upstream licenses/notices and distinguish pre-signing build receipts
from signed artifact identities. Public artifacts and installer checksums must
refer to the same reviewed build.

The default native installer exposes `~/Applications/Tmux IDE Alpha.app` as a
user-facing entry to the managed installation under
`~/Library/Application Support/tmux-ide/native-alpha`. Updates and rollback use
retained managed versions; the Applications entry must not overwrite an unrelated
app or link. Verify that install/update/rollback/uninstall preserve unrelated
entries, daemon processes and tmux sessions. A fresh second-Mac test and rollback
between two distinct signed native builds remain outstanding; same-build
reinstallation and first-install rollback refusal do not establish those claims.
