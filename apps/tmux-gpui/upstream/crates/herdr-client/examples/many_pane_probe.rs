//! Benchmark-only (#974): opens one session's streams through the app's own
//! client path (discover, select server, attach, controller) and measures
//! key-to-echo on the selected idle pane while the other panes stay open,
//! acked and drained. Speaks the many-pane contract
//! (apps/tmux-gpui/bridge/performance/many-pane/contract.ts): ProbeStart then
//! ProbeCommand lines on stdin, ProbeLine JSON on stdout. Never prints cells,
//! tickets or tokens. With `sshTarget` (#984) it reaches the daemon through
//! the app's SSH route instead of the local daemon record.
use herdr_client::{
    tmux_control::{Input, Lifetime},
    tmux_controller::{self, Controller},
    tmux_daemon::{
        self, CatalogAction, CatalogResult, CatalogSource, CatalogWorker, LocalDaemon,
        PreparedStream, TerminalSelection, WorkspaceInventory,
    },
    tmux_handoff::{Handoff, ServerScope},
    tmux_native_session::{self, surfaces},
    tmux_ssh::{SshTarget, TransportError},
    tmux_stream::{self, MAX_PANES, PaneStream, ViewerMode},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, BufRead, Read, Write},
    path::Path,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

const OPEN_TIMEOUT: Duration = Duration::from_secs(30);
/// The app's terminal loop wait when idle (browser_native_active.rs `idle`).
const IDLE: Duration = Duration::from_millis(5);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    /// Required without `ssh_target`; never read with it.
    daemon_record_path: Option<String>,
    /// The SSH destination of the route the app takes to a remote machine
    /// (#984); `ssh` resolves from PATH, as in the app.
    ssh_target: Option<String>,
    server_id: String,
    generation: String,
    live_session_id: String,
    workspace_name: String,
    target_pane: String,
    marker_prefix: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Command {
    #[serde(rename_all = "camelCase")]
    Echo {
        samples: u32,
        interval_ms: u64,
        timeout_ms: u64,
    },
    Stop,
}

/// Stops the probe with one `closed` line; the token never carries content.
struct Closed(&'static str);
impl<E: std::fmt::Display> From<E> for Closed {
    fn from(error: E) -> Self {
        eprintln!("many-pane probe: {error}");
        Closed("probe-error")
    }
}

fn emit(value: Value) {
    let mut out = io::stdout().lock();
    // A closed stdout ends the run at the next stdin EOF; nothing to report to.
    let _ = serde_json::to_writer(&mut out, &value);
    let _ = writeln!(out);
    let _ = out.flush();
}

fn stream_token(error: &tmux_stream::Error) -> &'static str {
    match error {
        tmux_stream::Error::EventBacklog => "event-backlog",
        tmux_stream::Error::CommandBacklog => "command-backlog",
        tmux_stream::Error::Disconnected => "disconnected",
        tmux_stream::Error::Expired => "expired",
        tmux_stream::Error::WebSocket(_) => "websocket",
        tmux_stream::Error::Io(_) => "io",
        _ => "transport",
    }
}
fn session_token(error: &tmux_native_session::Error) -> &'static str {
    match error {
        tmux_native_session::Error::Transport(inner) => stream_token(inner),
        tmux_native_session::Error::ControlBacklog => "control-backlog",
        tmux_native_session::Error::GraphicsBacklog => "graphics-backlog",
        tmux_native_session::Error::Cancelled => "cancelled",
        tmux_native_session::Error::WorkerStopped => "worker-stopped",
        _ => "session",
    }
}
fn controller_token(error: &tmux_controller::Error) -> &'static str {
    match error {
        tmux_controller::Error::Retired => "retired",
        tmux_controller::Error::Stopped(inner) => session_token(inner),
        tmux_controller::Error::Session(inner) => session_token(inner),
        tmux_controller::Error::Transport(inner) => stream_token(inner),
        tmux_controller::Error::Control(_) => "control",
        tmux_controller::Error::Topology(_) => "topology",
        _ => "controller",
    }
}
fn closed(error: tmux_controller::Error) -> Closed {
    eprintln!("many-pane probe: {error}");
    Closed(controller_token(&error))
}

/// The app drives native surfaces through its own macOS driver
/// (`browser_native_open.rs`). Terminal panes produce no surfaces, so this one
/// accepts and drops whatever arrives, keeping the app's spawn branch.
struct NoSurfaces;
impl surfaces::Driver for NoSurfaces {
    fn start(&mut self, _: &PaneStream) -> Result<(), surfaces::Failure> {
        Ok(())
    }
    fn accept(
        &mut self,
        _: &str,
        _: &surfaces::Committed,
        _: &PaneStream,
    ) -> Result<(), surfaces::Failure> {
        Ok(())
    }
    fn poll(
        &mut self,
        _: Instant,
        _: &surfaces::Committed,
        _: &PaneStream,
    ) -> Result<(), surfaces::Failure> {
        Ok(())
    }
    fn deadline(&self) -> Option<Instant> {
        None
    }
    fn close(&mut self) {}
}

/// What an open brings back on either route, before the probe picks a stream.
struct Opened {
    workspace_name: String,
    inventory: WorkspaceInventory,
    stream: Option<Box<PreparedStream>>,
}

/// The attach's stream when it is for the target pane, else the selection the
/// app's rule issues: the target's window when the session has more panes
/// than one stream carries.
fn choose(start: &Start, opened: Opened) -> Result<Result<Handoff, TerminalSelection>, Closed> {
    if opened.workspace_name != start.workspace_name {
        return Err(Closed("workspace-mismatch"));
    }
    if let Some(stream) = opened.stream
        && stream.selected == start.target_pane
    {
        return Ok(Ok(stream.handoff));
    }
    let inventory = opened.inventory;
    let window = inventory
        .windows
        .as_ref()
        .filter(|_| inventory.panes.len() > MAX_PANES)
        .and_then(|windows| {
            windows
                .iter()
                .find(|w| w.panes.contains(&start.target_pane))
        });
    Ok(Err(TerminalSelection {
        workspace_name: opened.workspace_name,
        live_session_id: start.live_session_id.clone(),
        selected_pane: start.target_pane.clone(),
        visible_panes: window.map_or(inventory.panes.clone(), |w| w.panes.clone()),
        mode: ViewerMode::Interactive,
        window: window.map(|w| w.id.clone()),
    }))
}

fn scope(start: &Start) -> ServerScope {
    ServerScope {
        server_id: start.server_id.clone(),
        generation: start.generation.clone(),
    }
}

/// Discover, select the server and attach as the app's Open stage does; fall
/// back to an issue with the app's selection when the attach brings no stream
/// for the target pane.
fn open_local(start: &Start, record: &str) -> Result<(Handoff, &'static str), Closed> {
    let daemon = Arc::new(LocalDaemon::discover(Path::new(record))?);
    daemon.list_servers()?;
    let client = daemon.select_server(&scope(start))?;
    let attached =
        client.attach_session(&start.live_session_id, Some(&start.target_pane), MAX_PANES)?;
    let opened = Opened {
        workspace_name: attached.workspace_name,
        inventory: attached.inventory,
        stream: attached.stream,
    };
    match choose(start, opened)? {
        Ok(handoff) => Ok((handoff, "attach")),
        Err(selection) => Ok((client.issue_terminal(&selection)?, "issue")),
    }
}

/// The SSH route (#984): the app's catalog worker on a remote source, as the
/// app drives a machine (`browser_native_local.rs` `start_remote`). The source
/// owns the `ssh -L` forward the streams dial, so it lives until the run ends.
/// Dropping it retires the worker and stops the forward, as the app's shutdown
/// does; the daemon behind it stays up.
struct Remote {
    worker: Option<CatalogWorker>,
    source: CatalogSource,
}
impl Remote {
    fn connect(target: &str) -> Result<Self, Closed> {
        let target = SshTarget::parse(target).map_err(|_| Closed("bad-start"))?;
        let source = CatalogSource::remote(target, None);
        Ok(Self {
            worker: Some(CatalogWorker::spawn_source(source.clone())?),
            source,
        })
    }
    /// One worker action, answered before `deadline`.
    fn run(&mut self, action: CatalogAction, deadline: Instant) -> Result<CatalogResult, Closed> {
        let worker = self.worker.as_mut().ok_or(Closed("probe-error"))?;
        worker.submit(action)?;
        loop {
            if let Some(result) = worker.poll()? {
                return result.map_err(remote_closed);
            }
            if Instant::now() >= deadline {
                worker.cancel();
                return Err(Closed("open-timeout"));
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    /// The first action runs `RemoteTransport::connect`: discovery over ssh,
    /// the app's forward, and the identity proof on the forwarded socket. The
    /// attach dials and proves the stream's socket the same way.
    fn open(&mut self, start: &Start) -> Result<(Handoff, &'static str), Closed> {
        let deadline = Instant::now() + OPEN_TIMEOUT;
        self.run(CatalogAction::Servers, deadline)?;
        let attach = CatalogAction::Attach {
            scope: scope(start),
            live_session_id: start.live_session_id.clone(),
            preferred: Some(start.target_pane.clone()),
            max_panes: MAX_PANES,
        };
        let CatalogResult::Attached {
            workspace_name,
            panes,
            windows,
            stream,
        } = self.run(attach, deadline)?
        else {
            return Err(Closed("probe-error"));
        };
        let opened = Opened {
            workspace_name,
            inventory: WorkspaceInventory { panes, windows },
            stream,
        };
        let selection = match choose(start, opened)? {
            Ok(handoff) => return Ok((handoff, "attach")),
            Err(selection) => selection,
        };
        let issue = CatalogAction::Issue {
            scope: scope(start),
            selection,
            retry_asked_by_person: false,
        };
        match self.run(issue, deadline)? {
            CatalogResult::Issued(handoff) => Ok((*handoff, "issue")),
            _ => Err(Closed("probe-error")),
        }
    }
}
impl Drop for Remote {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            let retired = worker.retire();
            let until = Instant::now() + Duration::from_secs(3);
            while !retired.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        if let Err(error) = self.source.shutdown() {
            eprintln!("many-pane probe: ssh route shutdown: {error}");
        }
    }
}

/// A remote failure's token names the SSH stage that failed. The error's own
/// text goes to stderr; it never carries the descriptor's token.
fn remote_closed(error: tmux_daemon::Error) -> Closed {
    eprintln!("many-pane probe: {error}");
    Closed(match &error {
        tmux_daemon::Error::Remote(inner) => match inner.cause() {
            TransportError::Discovery(_) => "ssh-discovery",
            TransportError::Tunnel(_) => "ssh-tunnel",
            TransportError::Connection(_) => "ssh-connection",
            TransportError::Timeout => "ssh-timeout",
            TransportError::Cancelled => "cancelled",
            // `cause` never answers with this one.
            TransportError::Explained { .. } => "probe-error",
        },
        tmux_daemon::Error::Retired => "cancelled",
        _ => "probe-error",
    })
}

/// The run's route: the local daemon record, or with `sshTarget` the app's
/// SSH route, which never reads the record.
fn open(start: &Start) -> Result<(Handoff, &'static str, Option<Remote>), Closed> {
    match (&start.ssh_target, &start.daemon_record_path) {
        (Some(target), _) => {
            let mut remote = Remote::connect(target)?;
            let (handoff, path) = remote.open(start)?;
            Ok((handoff, path, Some(remote)))
        }
        (None, Some(record)) => {
            let (handoff, path) = open_local(start, record)?;
            Ok((handoff, path, None))
        }
        (None, None) => Err(Closed("bad-start")),
    }
}

enum Phase {
    Idle,
    Due {
        at: Instant,
    },
    Sent {
        at: Instant,
        marker: String,
        deadline: Instant,
    },
}
struct Echo {
    remaining: u32,
    index: u32,
    interval: Duration,
    timeout: Duration,
    phase: Phase,
}

struct Probe {
    controller: Controller,
    target: String,
    prefix: String,
    started: Instant,
    serial: u64,
}
impl Probe {
    fn now(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
    fn input(&mut self, input: Input) -> Result<(), Closed> {
        let now = self.now();
        let committed = self
            .controller
            .committed(&self.target)
            .ok_or(Closed("target-missing"))?;
        let lifetime = Lifetime {
            generation: committed.identity.generation.clone(),
            incarnation: committed.identity.incarnation.clone(),
        };
        self.controller
            .input(&self.target, &lifetime, input, now)
            .map_err(closed)?;
        Ok(())
    }
    fn shows(&self, marker: &str) -> bool {
        self.controller
            .committed(&self.target)
            .and_then(|p| p.snapshot.as_ref())
            .is_some_and(|s| {
                s.grid.iter().any(|row| {
                    row.cells()
                        .map(|c| c.grapheme)
                        .collect::<String>()
                        .contains(marker)
                })
            })
    }
    /// One turn of the echo run after a poll; `target_updated` says whether
    /// that poll committed the target pane.
    fn step(&mut self, echo: &mut Echo, target_updated: bool) -> Result<(), Closed> {
        let now = Instant::now();
        match &echo.phase {
            Phase::Idle => {}
            Phase::Due { at } => {
                if now >= *at && self.controller.input_ready() {
                    // A probe-wide serial keeps every marker new on screen, even
                    // across echo commands; `index` stays per command.
                    self.serial += 1;
                    let marker = format!("{}{}", self.prefix, self.serial);
                    if self.shows(&marker) {
                        return Err(Closed("marker-on-screen"));
                    }
                    let at = Instant::now();
                    self.input(Input::Text(marker.clone()))?;
                    echo.phase = Phase::Sent {
                        at,
                        marker,
                        deadline: at + echo.timeout,
                    };
                }
            }
            Phase::Sent {
                at,
                marker,
                deadline,
            } => {
                let seen = target_updated && self.shows(marker);
                if seen || now >= *deadline {
                    if seen {
                        let latency = now.duration_since(*at).as_secs_f64() * 1000.0;
                        emit(json!({"type":"echo","index":echo.index,"latencyMs":latency}));
                    } else {
                        emit(json!({"type":"echo-timeout","index":echo.index}));
                    }
                    // Keep each marker on its own line; not timed.
                    if self.controller.input_ready() {
                        self.input(Input::Key("Enter".into()))?;
                    }
                    echo.index += 1;
                    echo.remaining -= 1;
                    echo.phase = if echo.remaining == 0 {
                        Phase::Idle
                    } else {
                        Phase::Due {
                            at: now + echo.interval,
                        }
                    };
                }
            }
        }
        Ok(())
    }
}

fn stdin_lines() -> mpsc::Receiver<io::Result<Vec<u8>>> {
    let (send, receive) = mpsc::sync_channel(16);
    std::thread::spawn(move || {
        let mut reader = io::stdin().lock();
        loop {
            let mut bytes = Vec::new();
            let result = (&mut reader).take(65537).read_until(b'\n', &mut bytes);
            if matches!(result, Ok(0)) || bytes.len() > 65536 {
                break;
            }
            if send.send(result.map(|_| bytes)).is_err() {
                break;
            }
        }
    });
    receive
}

fn run() -> Result<(), Closed> {
    let lines = stdin_lines();
    let first = lines.recv().map_err(|_| Closed("no-start"))??;
    let start: Start = serde_json::from_slice(&first).map_err(|_| Closed("bad-start"))?;
    let started = Instant::now();
    // Dropped after the probe: the controller's streams dial its forward.
    let (handoff, path, remote) = open(&start)?;
    // The route the streams took, named in the ready line so the harness can
    // refuse a run whose probe did not take the route it asked for.
    let route = if remote.is_some() { "ssh" } else { "local" };
    eprintln!(
        "many-pane probe: {route} route, stream via {path}, native surfaces {}, many-pane {}",
        handoff.native_surfaces, handoff.many_pane
    );
    let panes: Vec<String> = handoff.descriptor.panes.clone();
    // With 126 granted (#975) only the selected window's panes are seeded on
    // open; every other pane is a status pane until it is shown.
    let many_pane = handoff.many_pane;
    let controller = if handoff.native_surfaces {
        Controller::spawn_with_surfaces(handoff, Box::new(NoSurfaces))
    } else {
        Controller::spawn(handoff)
    }
    .map_err(closed)?;
    let mut probe = Probe {
        controller,
        target: start.target_pane,
        prefix: start.marker_prefix,
        started,
        serial: 0,
    };
    let now = probe.now();
    probe.controller.presence(true, 1, now).map_err(closed)?;
    let mut seeded = BTreeSet::new();
    let mut commits: BTreeMap<String, u64> = BTreeMap::new();
    let mut open_ms = None;
    let mut ready = false;
    let mut echo = Echo {
        remaining: 0,
        index: 0,
        interval: Duration::ZERO,
        timeout: Duration::ZERO,
        phase: Phase::Idle,
    };
    loop {
        let _ = probe.controller.updated().recv_timeout(IDLE);
        let now = probe.now();
        let update = probe.controller.poll(now).map_err(closed)?;
        for pane in update.panes.keys() {
            *commits.entry(pane.clone()).or_default() += 1;
        }
        if !ready {
            for pane in &panes {
                if probe.controller.committed(pane).is_some() {
                    seeded.insert(pane.clone());
                }
            }
            let expected: Vec<String> = if many_pane {
                probe
                    .controller
                    .topology()
                    .layouts()
                    .values()
                    .find(|layout| {
                        layout
                            .panes
                            .iter()
                            .any(|row| row.pane.as_deref() == Some(probe.target.as_str()))
                    })
                    .map(|layout| {
                        layout
                            .panes
                            .iter()
                            .filter_map(|row| row.pane.clone())
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                panes.clone()
            };
            if open_ms.is_none()
                && !expected.is_empty()
                && expected.iter().all(|pane| seeded.contains(pane))
            {
                open_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
            }
            if let Some(open_ms) = open_ms
                && probe.controller.input_ready()
                && probe.controller.selected() == probe.target
            {
                ready = true;
                emit(
                    json!({"type":"ready","panes":panes.len(),"openMs":open_ms,"route":route,"manyPane":many_pane}),
                );
            } else if started.elapsed() > OPEN_TIMEOUT {
                return Err(Closed("open-timeout"));
            }
        } else {
            let target_updated = update.panes.contains_key(&probe.target);
            probe.step(&mut echo, target_updated)?;
        }
        match lines.try_recv() {
            Ok(bytes) => {
                let bytes = bytes?;
                match serde_json::from_slice(&bytes).map_err(|_| Closed("bad-command"))? {
                    Command::Stop => break,
                    Command::Echo { .. } if !ready => return Err(Closed("echo-before-ready")),
                    Command::Echo {
                        samples,
                        interval_ms,
                        timeout_ms,
                    } => {
                        if !matches!(echo.phase, Phase::Idle) {
                            return Err(Closed("echo-busy"));
                        }
                        echo = Echo {
                            remaining: samples,
                            index: 0,
                            interval: Duration::from_millis(interval_ms),
                            timeout: Duration::from_millis(timeout_ms),
                            phase: if samples == 0 {
                                Phase::Idle
                            } else {
                                Phase::Due { at: Instant::now() }
                            },
                        };
                    }
                }
            }
            Err(mpsc::TryRecvError::Empty) => {}
            Err(mpsc::TryRecvError::Disconnected) => break,
        }
    }
    probe.controller.retire();
    // The forward ends before `done`, so the harness's cleanup finds no ssh.
    drop(remote);
    eprintln!("many-pane probe: commits per pane {commits:?}");
    emit(json!({"type":"done"}));
    Ok(())
}

fn main() {
    // Offers capability 126 to a daemon that grants it, as the app does;
    // `--no-many-pane` measures the path without it.
    match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => {}
        [only] if only == "--no-many-pane" => tmux_daemon::withhold_many_pane(),
        _ => {
            eprintln!("usage: many_pane_probe [--no-many-pane]");
            std::process::exit(2);
        }
    }
    if let Err(Closed(reason)) = run() {
        emit(json!({"type":"closed","reason":reason}));
        std::process::exit(1);
    }
}
