# Manual smokes

No CI job runs these. Each needs a real GUI, a real OpenSSH server, an operator,
or an ignored Rust test binary, and covers something no CI test does. Run them
from the repository root with `node --import tsx apps/tmux-gpui/bridge/manual/<file>`.

- `direct-terminal-smoke.mjs`: seeds the alternate-screen projection through `tmux_direct_probe`.
- `home-recovery-smoke.mjs`: Home load-more over 33 real agents with a real daemon.
- `kitty-graphics-smoke.mjs`: kitty graphics passthrough in real tmux, digest reattach and re-pull from the daemon store.
- `live-smoke.mjs`: daemon replacement gets a new generation, and the retired preview gets no state.
- `local-setup-smoke.mjs`: a real managed daemon start with one owner and an owned shutdown.
- `native-config-namespace-smoke.mjs`: runs the ignored Rust config-namespace test against the TypeScript runtime namespace.
- `native-discovery-smoke.mjs`: runs the ignored Rust discovery and native-local GUI tests against an owned daemon.
- `native-fault-log-smoke.mjs`: restarts an owned daemon's terminal source under the ignored Rust fault-log test; the app and daemon logs must name the same fault and pane.
- `native-font-smoke.mjs`: packaged GUI font save and restart, with no PTY leakage (operator-driven).
- `native-pane-selection-smoke.mjs`: packaged two-pane selection and pane chrome, with screenshots.
- `native-pane-split-smoke.mjs`: a menu split in the GUI adds exactly one pane and keeps the source PID.
- `native-home-requests-smoke.mjs`: counts daemon requests before Home and requests and publications during a minute of idle Home, under the ignored Rust Home test.
- `native-paste-smoke.mjs`: the real clipboard to GUI to PTY path, including bracketed paste.
- `native-connection-soak.mjs`: the app without a window against an owned daemon and tmux server, with faults injected in a loop (the daemon closing streams as "daemon-shutdown", restarts on a new port, a killed or frozen daemon, sessions and the tmux server killed, a pane split elsewhere). Prints per fault: disconnects, time to recover, and every state that did not recover by itself. `SOAK_INACTIVE=1` runs it as an inactive window, `SOAK_MODE=late-daemon` starts the app before the daemon. `SOAK_MODE=requests` injects nothing and prints the daemon requests the app sends to load Home, open a session, sit in it for a minute and create a session. `SOAK_CLI` names the daemon bundle; the report keeps the log of every daemon the run started. Fails if anything needed a click.
- `native-remote-copy-smoke.mjs`: a copy (OSC 52) in a pane reached over an owned sshd lands on the real Mac pasteboard after typing, is only offered without typing, and a read query, a copy over 1 MB or a copy from a session the window does not show writes nothing; `--expect unsupported` checks that an older daemon gets no lane. Restores the pasteboard.
- `native-port-forward-smoke.mjs`: a dev server on an owned sshd host's loopback answers HTTP and a WebSocket upgrade through a port forward (#899) over the app's tunnel, an 8 MB body passes intact, a closed forward frees its local port, and the daemon's own port answers nothing.
- `native-reconnect-smoke.mjs`: drops, freezes and restarts an owned daemon under the ignored Rust reconnect test; the frame must stay on screen and typing must work after each step.
- `native-recovery-smoke.mjs`: daemon replacement in the same running app, with a signal file.
- `native-ssh-smoke.mjs`: runs the ignored Rust OpenSSH tests against an owned sshd.
- `native-theme-smoke.mjs`: the GUI theme picker saves to an isolated config and keeps unrelated keys.
- `native-upload-smoke.mjs`: a pasted PNG and a dropped `.md` file (#900) uploaded through the `upload_probe` example over an owned sshd land byte-identical in the daemon's uploads directory (file 0600, directory 0700); a file over 32 MiB is refused, and the daemon answers 413 over its cap.
- `native-visual-smoke.mjs`: visual capture of the native app; `--prepare-only` only prepares the tmux screen.
- `native-window-nav-smoke.mjs`: GUI window navigation with a narrow window and long labels.
- `packaged-app-smoke.mjs`: type into a packaged app and check the pane capture.
- `route-probe-daemon.ts`: the daemon's HTTP routes from a named checkout, started by the ignored Rust test `a_reset_keeps_a_route_to_the_real_daemon_until_it_is_replaced` (#1012). `TMUX_IDE_TEST_ROUTE_DAEMON` names this checkout, or an older release's with its packages installed.
