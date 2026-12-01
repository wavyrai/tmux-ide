//! A paired frame-time measurement (#865, item 3): a busy terminal pane
//! beside a 20,000-line reader, against the same window with no reader.
//! Each round draws one terminal frame in each window, in alternating order.
//! Ignored: timing, run by hand in a release build:
//!
//! ```sh
//! cargo test --release -p tmux-ide-gpui --all-features --lib \
//!   reader_frame_time -- --ignored --nocapture
//! ```
#![allow(clippy::unwrap_used)]
use super::{SnapshotView, agent_spinner, browser, display_frame::DisplayFrame, fit_test_support};
use core::prelude::v1::test;
use gpui::*;
use herdr_client::protocol::{CellData, FrameData};
use std::{
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

const COLS: u16 = 160;
const ROWS: u16 = 48;
const ROUNDS: usize = 300;

/// A full screen of text that differs with `seed`, as a busy program writes.
fn screen(seed: usize) -> DisplayFrame {
    let cells = (0..usize::from(COLS) * usize::from(ROWS))
        .map(|at| CellData {
            symbol: char::from(b'a' + ((at + seed) % 26) as u8).to_string(),
            fg: 7,
            bg: 0,
            modifier: 0,
            skip: false,
            hyperlink: None,
        })
        .collect();
    DisplayFrame::Legacy(Arc::new(FrameData {
        width: COLS,
        height: ROWS,
        cursor: None,
        hyperlinks: vec![],
        graphics: vec![],
        cells,
    }))
}

fn reader(lines: usize) -> Arc<super::reader::Published> {
    let mut source = String::from("# Notes\n\n");
    for line in 0..lines {
        source.push_str(&format!("Line {line} of the notes, with a few words.\n\n"));
    }
    Arc::new(super::reader::Published {
        name: "notes.md".into(),
        folder: "docs".into(),
        status: super::reader::Status::Ready,
        doc: Some(Arc::new(bezel_markdown::parse(&source))),
        lossy: false,
        generation: 1,
    })
}

struct Host {
    content: AnyView,
}
impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.content.clone())
    }
}

/// A window as the app builds it: two panes side by side, a terminal on the
/// left and, with `lines`, a reader on the right.
fn open(cx: &mut TestAppContext, lines: Option<usize>) -> (AnyWindowHandle, Entity<SnapshotView>) {
    let (sender, receiver) = mpsc::sync_channel(4096);
    std::mem::forget(receiver);
    let mut snapshot = None;
    let window = cx.add_window(|window, cx| {
        let view = cx.new(|cx| {
            let mut view = fit_test_support::fixture_view(
                window,
                cx,
                sender,
                7,
                browser::State {
                    surface: browser::Surface::Workspace,
                    ..Default::default()
                },
            );
            let frame = screen(0);
            view.frame = Some(frame.clone());
            view.browser_state.frame = Some(frame);
            view.browser_state.regions = serde_json::from_value(serde_json::json!([
                {"id": "pane-a", "left": 0, "top": 0, "width": COLS / 2, "height": ROWS},
                {"id": "pane-b", "left": COLS / 2 + 1, "top": 0,
                    "width": COLS / 2 - 1, "height": ROWS},
            ]))
            .unwrap();
            view.browser_state.request = 7;
            view.browser_state.input_ready = true;
            view.browser_state.selected_session = Some("session".into());
            view.browser_state.selected_pane = Some("pane-a".into());
            view.browser_state.panes = ["pane-a", "pane-b"]
                .into_iter()
                .map(|id| browser::Choice {
                    id: id.into(),
                    label: id.into(),
                    pane_count: None,
                    window_id: Some("window".into()),
                    browser_icon: None,
                    display_name_source: None,
                    window_label: None,
                    largest_window: None,
                })
                .collect();
            if let Some(lines) = lines {
                view.browser_state
                    .readers
                    .insert("pane-b".into(), reader(lines));
            }
            view
        });
        snapshot = Some(view.clone());
        Host {
            content: agent_spinner::window_root(view, window, cx).into(),
        }
    });
    let window: AnyWindowHandle = window.into();
    VisualTestContext::from_window(window, cx).simulate_resize(size(px(1600.), px(1000.)));
    (window, snapshot.unwrap())
}

/// One terminal frame in `window`: a new screen, and how long its draw took.
fn frame(
    cx: &mut TestAppContext,
    window: AnyWindowHandle,
    snapshot: &Entity<SnapshotView>,
    seed: usize,
) -> Duration {
    cx.update_window(window, |_, window, cx| {
        snapshot.update(cx, |view, cx| {
            let frame = screen(seed);
            view.frame = Some(frame.clone());
            view.browser_state.frame = Some(frame);
            cx.notify();
        });
        let start = Instant::now();
        window.draw(cx).clear(cx);
        start.elapsed()
    })
    .unwrap()
}

fn summary(name: &str, mut times: Vec<Duration>) {
    times.sort();
    let at = |q: f64| times[((times.len() - 1) as f64 * q) as usize];
    eprintln!(
        "{name}: median {:?}, p90 {:?}, p99 {:?}, n {}",
        at(0.5),
        at(0.9),
        at(0.99),
        times.len()
    );
}

#[gpui::test]
#[ignore = "timing, run by hand"]
fn reader_frame_time(cx: &mut TestAppContext) {
    let (with, with_view) = open(cx, Some(20_000));
    let (without, without_view) = open(cx, None);
    for seed in 0..10 {
        frame(cx, with, &with_view, seed);
        frame(cx, without, &without_view, seed);
    }
    // The work happens: the reader is painted in one window and not the
    // other. Debug selectors exist in debug builds only.
    #[cfg(debug_assertions)]
    {
        let painted = |window, cx: &mut TestAppContext| {
            VisualTestContext::from_window(window, cx)
                .debug_bounds("reader:pane-b")
                .is_some()
        };
        assert!(painted(with, cx) && !painted(without, cx));
    }
    let (mut a, mut b) = (Vec::new(), Vec::new());
    for round in 0..ROUNDS {
        let seed = 10 + round;
        if round % 2 == 0 {
            a.push(frame(cx, with, &with_view, seed));
            b.push(frame(cx, without, &without_view, seed));
        } else {
            b.push(frame(cx, without, &without_view, seed));
            a.push(frame(cx, with, &with_view, seed));
        }
    }
    summary("terminal frame beside a 20,000-line reader", a);
    summary("terminal frame with no reader", b);
}
