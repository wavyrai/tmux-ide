//! Direct terminal route. The pipe carries catalog metadata and one-use capabilities only.
use super::super::{
    browser_direct::NativePresentation,
    browser_native_actions::{self, ActionOwner},
    browser_native_divider::{DividerOwner, SplitResponse},
    browser_native_editor::{Editor, ReadContext, Response as EditorResponse},
    browser_native_graphics::Graphics,
    browser_native_history::{Cache, History, Response},
    browser_native_input::{self, InputOwner},
    browser_native_owner::{self, Owner},
};
use super::*;
use herdr_client::{tmux_controller::Controller, tmux_handoff::Event};
use std::time::{Duration, Instant};

#[derive(Debug, thiserror::Error)]
enum NativeError {
    #[cfg(target_os = "macos")]
    #[error("native surface publication failed")]
    Surface(#[from] crate::tmux_native_surface::driver::Error),
    #[error("direct terminal handoff failed")]
    Handoff(#[from] herdr_client::tmux_handoff::Error),
    #[error("direct terminal controller failed")]
    Controller(#[from] herdr_client::tmux_controller::Error),
    #[error("direct terminal input scheduler failed")]
    Input(#[from] browser_native_input::Error),
    #[error("direct terminal action failed")]
    Action(#[from] browser_native_actions::Error),
    #[error("direct owner action failed")]
    Owner(#[from] browser_native_owner::Error),
    #[error("direct terminal presentation failed")]
    Presentation(#[from] Error),
}
#[path = "browser_native_diagnostics.rs"]
mod diagnostics;
/// Commands that may wait behind one admission before newer ones are refused.
const MAX_PENDING: usize = 64;
const PENDING_REFUSED: &str = "Terminal busy — input refused. Retype when it catches up.";
use super::super::browser_native_transition as transition;
#[path = "browser_native_hold.rs"]
mod hold;
#[path = "browser_native_loss.rs"]
mod loss;
#[path = "browser_native_open.rs"]
mod open;
#[path = "browser_native_park.rs"]
mod park;
#[path = "browser_native_run.rs"]
mod run;
use run::{Ended, Run, Seen};
/// Why the loop ended, for its last log line. Each one is the loop's owner
/// going away or breaking the order of its events, never a terminal stream.
const CLOSED: &str = "its catalog closed";
const WINDOW: &str = "its window closed";
const REFUSED: &str = "its catalog took no command";
const STALE: &str = "an open older than its catalog";
enum Incoming {
    NativeOwner(Box<browser_native_owner::Response>),
    Catalog(Box<State>),
    Handoff(Event),
    History(Response),
    Editor(EditorResponse),
    Split(SplitResponse),
    Owner {
        id: String,
        request: u64,
        bytes: Vec<u8>,
    },
    Closed,
}
struct Active {
    id: String,
    request: u64,
    // A refused UI navigation does not change the terminal admission scope.
    input_epoch: u64,
    session: String,
    controller: Controller,
    presentation: NativePresentation,
    graphics: Graphics,
    #[cfg(target_os = "macos")]
    surfaces: super::super::browser_native_surfaces::Scene,
    input: InputOwner,
    selection_notice: Option<Command>,
    history: History,
    editor: Editor,
    editor_notice: Option<Command>,
    history_notice: Option<Command>,
    actions: ActionOwner,
    divider: DividerOwner,
    split_notice: Option<Command>,
    reissue: bool,
    preferred_pane: Option<String>,
    owner: Owner,
    stream_interrupted: bool,
    owner_notice: Option<Command>,
    action_status: active::Outcome,
    catalog_only: bool,
    daemon_version: Option<String>,
    generation: String,
    topology_notice: Option<Command>,
    topology_sent: catalog_notice::CatalogNotice,
    metadata_notice: Option<Command>,
    metadata_sent: Option<(u64, u64, String)>,
}
#[path = "browser_native_active.rs"]
pub(super) mod active;
#[path = "browser_native_catalog.rs"]
mod catalog_notice;
fn revoke(active: &mut Option<Active>, state: &mut State) {
    if let Some(mut old) = active.take() {
        old.controller.retire();
    }
    state.frame = None;
    state.input_ready = false;
    state.input_targets.clear();
    state.native_focus_target = None;
    state.selection_identity = None;
    state.copy_region = None;
    state.regions.clear();
    state.graphics.clear();
    #[cfg(target_os = "macos")]
    {
        state.native_surfaces = None;
    }
    state.pane_actions = None;
    state.resize_token = None;
    state.split_layout = None;
}
fn revoke_connection(
    active: &mut Option<Active>,
    state: &mut State,
    output: &mut impl FnMut(Command) -> Result<(), Error>,
) {
    if let Some(value) = active.as_mut().and_then(|a| a.editor.cancel()) {
        let _ = output(Command::NativeEditorCancel { value });
    }
    revoke(active, state);
}
fn navigates(command: &Command) -> bool {
    matches!(
        command,
        Command::Home { .. }
            | Command::Pane { .. }
            | Command::Session { .. }
            | Command::Machine { .. }
            | Command::Refresh { .. }
            | Command::UseMachine { .. }
            | Command::SessionTab { .. }
            | Command::SessionHistory { .. }
            | Command::FleetSession { .. }
            | Command::FleetServer { .. }
            | Command::CreateSession { .. }
            | Command::MachineProfile { .. }
            | Command::OpenWorkspaceFleetAgent { .. }
            | Command::OpenWorkspaceAgent { .. }
            | Command::OpenPaletteAgent { .. }
            | Command::OpenAttentionAgent { .. }
            | Command::OpenAgent { .. }
    )
}
fn send_state(mailbox: &Mailbox, state: &State) {
    if let Ok(mut slot) = mailbox.lock() {
        *slot = Some(Some(state.clone()));
    }
}
fn accept_pipe(
    bytes: &[u8],
    reader: &mut Reader,
    tx: &mpsc::SyncSender<Incoming>,
) -> Result<(), Error> {
    #[derive(Deserialize)]
    struct Kind {
        #[serde(rename = "type")]
        kind: Option<String>,
    }
    let kind: Kind = serde_json::from_slice(bytes)?;
    let message = if matches!(
        kind.kind.as_deref(),
        Some("native-terminal-open" | "native-terminal-close")
    ) {
        Incoming::Handoff(
            Event::parse(bytes)
                .map_err(|_| Error::Invalid("invalid native capability envelope"))?,
        )
    } else if kind.kind.as_deref() == Some("native-editor-result") {
        Incoming::Editor(
            EditorResponse::parse(bytes).ok_or(Error::Invalid("invalid editor result"))?,
        )
    } else if kind.kind.as_deref() == Some("native-split-layout-result") {
        Incoming::Split(
            SplitResponse::parse(bytes).ok_or(Error::Invalid("invalid split metadata response"))?,
        )
    } else if kind.kind.as_deref() == Some("native-owner-action-result") {
        #[derive(Deserialize)]
        struct Header {
            id: String,
            request: u64,
        }
        if bytes.len() > 16384 {
            return Err(Error::Invalid("owner response too large"));
        }
        let header: Header = serde_json::from_slice(bytes)?;
        Incoming::Owner {
            id: header.id,
            request: header.request,
            bytes: bytes.to_vec(),
        }
    } else if kind.kind.as_deref() == Some("native-history-result") {
        Incoming::History(Response::parse(bytes)?)
    } else {
        let state = reader.accept(bytes)?;
        if state.frame.is_some() || state.input_ready || !state.graphics.is_empty() {
            return Err(Error::Invalid("broker sent terminal data on native route"));
        }
        Incoming::Catalog(Box::new(state))
    };
    tx.send(message)
        .map_err(|_| Error::Invalid("native route closed"))
}
fn read_broker(
    input: &mut impl BufRead,
    reader: &mut Reader,
    tx: &mpsc::SyncSender<Incoming>,
    binary: bool,
) -> Result<(), Error> {
    if binary {
        let mut parser = decode::binary::Parser::default();
        let mut bytes = [0; 65536];
        loop {
            let n = input.read(&mut bytes)?;
            if n == 0 {
                return parser.finish();
            }
            parser.push(&bytes[..n], |kind, payload| {
                if !matches!(kind, decode::binary::Kind::Json) {
                    return Err(Error::Invalid("terminal payload on broker pipe"));
                }
                accept_pipe(payload, reader, tx)?;
                Ok(true)
            })?;
        }
    } else {
        loop {
            let mut line = Vec::new();
            let n = input
                .by_ref()
                .take(8 * 1024 * 1024 + 1)
                .read_until(b'\n', &mut line)?;
            if n == 0 {
                return Ok(());
            }
            if n > 8 * 1024 * 1024 || line.last() != Some(&b'\n') {
                return Err(Error::Invalid("invalid broker publication bound"));
            }
            accept_pipe(&line, reader, tx)?;
        }
    }
}
fn read_pipe(mut input: impl BufRead, binary: bool, tx: mpsc::SyncSender<Incoming>) {
    let mut reader = Reader::default();
    let result = read_broker(&mut input, &mut reader, &tx, binary);
    if result.is_err() {
        eprintln!("tmux-preview: native broker pipe rejected");
    }
    let _ = tx.send(Incoming::Closed);
}
fn write_pipe_command(output: &mut impl Write, command: &Command) -> Result<(), Error> {
    let mut bytes = serde_json::to_vec(command)?;
    bytes.push(b'\n');
    output.write_all(&bytes)?;
    output.flush()?;
    Ok(())
}
pub(super) fn start(kitty: super::super::kitty_graphics::Store) -> Bridge {
    let binary = std::env::var("TMUX_IDE_GUI_NATIVE_ENCODING").as_deref() == Ok("binary-rle-v1");
    start_io(
        kitty,
        || BufReader::new(std::io::stdin().lock()),
        || std::io::stdout().lock(),
        binary,
    )
}
// Construct handles inside their owning threads, preserving lock lifetimes and ordered I/O.
pub(in crate::tmux_snapshot) fn start_io<R: BufRead, W: Write>(
    kitty: super::super::kitty_graphics::Store,
    input: impl FnOnce() -> R + Send + 'static,
    output: impl FnOnce() -> W + Send + 'static,
    binary: bool,
) -> Bridge {
    let (tx, rx) = mpsc::sync_channel(8);
    std::thread::spawn(move || read_pipe(input(), binary, tx));
    start_events(kitty, rx, false, move || {
        let mut output = output();
        move |command| write_pipe_command(&mut output, &command)
    })
}

// The terminal loop consumes typed events and moves commands to its owner.
// Only the legacy pipe adapter above serializes catalog/control messages.
fn start_events<F: FnMut(Command) -> Result<(), Error>>(
    kitty: super::super::kitty_graphics::Store,
    rx: mpsc::Receiver<Incoming>,
    hold_frames: bool,
    output: impl FnOnce() -> F + Send + 'static,
) -> Bridge {
    let mailbox = Arc::new(MailboxSlot::default());
    let incoming = mailbox.clone();
    let (commands, receiver) = mpsc::sync_channel(32);
    let holds_frames = hold::Hold::new(hold_frames).enabled();
    std::thread::spawn(move || {
        let run = Run {
            kitty,
            events: rx,
            commands: &receiver,
            mailbox: &incoming,
            hold_frames,
            seen: &mut Seen::default(),
        };
        run_events(run, output());
        if let Ok(mut slot) = incoming.lock() {
            *slot = Some(None);
        }
    });
    Bridge::new(mailbox, commands, holds_frames)
}
#[path = "browser_native_events.rs"]
mod events;
use events::run_events;

#[cfg(test)]
#[path = "browser_native_transport_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "browser_native_selection_tests.rs"]
mod selection_tests;

#[cfg(test)]
#[path = "browser_native_backend_tests.rs"]
mod backend_tests;

#[path = "browser_native_local.rs"]
mod local;
pub(in crate::tmux_snapshot) use local::{NativeOwner, start as start_local};

#[cfg(unix)]
pub(in crate::tmux_snapshot) use local::start_remote;
