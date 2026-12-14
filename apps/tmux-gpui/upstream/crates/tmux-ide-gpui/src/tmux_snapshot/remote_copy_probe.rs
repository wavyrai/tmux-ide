//! Opt-in live check of remote copy on the real Mac pasteboard, built only
//! with the `integration-test` feature and never shipped. It runs the app's
//! own pieces with no window: the bridge lane to one machine, the copy policy
//! (`RemoteCopy`) and the pasteboard write, on gpui's macOS platform. It never
//! reads the pasteboard; the driver checks it with `pbpaste`.
//!
//! The machine is `TMUX_IDE_REMOTE_COPY_PROBE_RECORD`, a private daemon.json;
//! its port may be the local end of the app's SSH tunnel to a remote daemon
//! (`bridge/manual/native-remote-copy-smoke.mjs`). Stdout is one JSON line
//! per event. Stdin takes `typed <session> <pane>` (the window shows that tmux
//! session, and the user just typed into the focused pane) or
//! `idle <session> <pane>` (focused, no typing); for each, the
//! probe applies the next copy the lane reports and prints what it did.
use super::{Context, RemoteCopy};
use anyhow::{Result, anyhow, bail};
use gpui::{App, Application, AsyncApp, ClipboardItem};
use herdr_client::tmux_daemon::{
    BridgeEvent, CatalogSource, RemoteBridgeWorker, remote_clipboard::Focus,
};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const LIVE_WITHIN: Duration = Duration::from_secs(30);
const COPY_WITHIN: Duration = Duration::from_secs(15);

fn emit(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn source() -> Result<CatalogSource> {
    let record = std::env::var("TMUX_IDE_REMOTE_COPY_PROBE_RECORD")
        .map_err(|_| anyhow!("set TMUX_IDE_REMOTE_COPY_PROBE_RECORD"))?;
    Ok(CatalogSource::Local(record.into()))
}

/// One stdin line and the copy the lane reported after it.
struct Step {
    typed: bool,
    session: String,
    pane: String,
    event: Option<BridgeEvent>,
}

fn until<T>(within: Duration, mut probe: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + within;
    loop {
        if let Some(value) = probe() {
            return Some(value);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(2));
    }
}

/// Reads stdin and the lane off the UI thread; the policy and the write stay
/// on it, as in the app.
fn feed(steps: mpsc::Sender<Step>) -> Result<()> {
    let worker = RemoteBridgeWorker::spawn(source()?, || {})?;
    if until(LIVE_WITHIN, || worker.live().then_some(())).is_none() {
        bail!("lane not live: {:?}", worker.take_end());
    }
    emit(&json!({"type": "lane-live"}));
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let words: Vec<&str> = line.split(' ').collect();
        let (typed, session, pane) = match words.as_slice() {
            ["typed", session, pane] => (true, (*session).to_owned(), (*pane).to_owned()),
            ["idle", session, pane] => (false, (*session).to_owned(), (*pane).to_owned()),
            _ => bail!("unknown step {line:?}"),
        };
        let event = until(COPY_WITHIN, || worker.take_events().into_iter().last());
        if steps
            .send(Step {
                typed,
                session,
                pane,
                event,
            })
            .is_err()
        {
            break;
        }
    }
    Ok(())
}

fn apply(copy: &mut RemoteCopy, step: Step, cx: &mut App) {
    let Some(event) = step.event else {
        emit(&json!({"type": "no-copy", "pane": step.pane}));
        return;
    };
    let now = Instant::now();
    // The app stamps input when a key reaches the pane; the copy follows it.
    if step.typed {
        copy.note_input(Some(&step.session), &step.pane, now);
    }
    let shown = |_: &str| true;
    let session = Some(step.session.as_str());
    let context = Context {
        session,
        focus: Focus {
            window_active: true,
            selected_pane: Some(&step.pane),
        },
        shown: &shown,
        machine: "probe",
    };
    let from = event.pane_id().to_owned();
    let from_session = event.session().to_owned();
    match copy.receive(event, &context, now) {
        Some(text) => {
            let bytes = text.len();
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            emit(
                &json!({"type": "written", "session": from_session, "pane": from, "bytes": bytes,
                "note": copy.note(session, &from, now)}),
            );
        }
        None => emit(
            &json!({"type": "not-written", "session": from_session, "pane": from,
            "offer": copy.offer(session, &from).map(|offer| offer.text.len()),
            "note": copy.note(session, &from, now)}),
        ),
    }
}

/// Runs until stdin closes. Must run on the main thread. gpui's quit ends the
/// process, so a failure is reported as an `error` line first.
pub(crate) fn run() -> Result<()> {
    let (steps, received) = mpsc::channel();
    let feeder = thread::spawn(move || {
        let result = feed(steps);
        if let Err(error) = &result {
            emit(&json!({"type": "error", "error": format!("{error:#}")}));
        }
        result
    });
    Application::with_platform(gpui_platform::current_platform(false)).run(move |cx| {
        cx.spawn(async move |cx: &mut AsyncApp| {
            let mut copy = RemoteCopy::new(None);
            loop {
                match received.try_recv() {
                    Ok(step) => cx.update(|cx| apply(&mut copy, step, cx)),
                    Err(mpsc::TryRecvError::Empty) => {
                        cx.background_executor()
                            .timer(Duration::from_millis(5))
                            .await;
                    }
                    Err(mpsc::TryRecvError::Disconnected) => break,
                }
            }
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
    feeder
        .join()
        .map_err(|_| anyhow!("probe feeder panicked"))?
}
