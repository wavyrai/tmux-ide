//! Render counts in the window as the app builds it, `SnapshotView` cached
//! under its root (#865, item 3): a panel interaction does not render the
//! terminal canvas, and a terminal frame does not render a panel's body,
//! also with a 20,000-line document.
use super::*;
use crate::tmux_snapshot::{
    agent_spinner,
    reader::{Published, Status},
    terminal_render,
};

struct Window_ {
    snapshot: Entity<SnapshotView>,
    content: AnyView,
}
impl Render for Window_ {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.content.clone())
    }
}

/// A Markdown file of `lines` paragraphs.
pub(super) fn long_doc(lines: usize) -> Arc<bezel_markdown::Doc> {
    let mut source = String::from("# Notes\n\n");
    for line in 0..lines {
        source.push_str(&format!("Line {line} of the notes, with a few words.\n\n"));
    }
    Arc::new(bezel_markdown::parse(&source))
}

fn published(doc: Arc<bezel_markdown::Doc>, generation: u64) -> Arc<Published> {
    Arc::new(Published {
        name: "notes.md".into(),
        folder: "docs".into(),
        status: Status::Ready,
        doc: Some(doc),
        lossy: false,
        generation,
    })
}

/// The app's window with a reader over `pane-a`, drawn twice.
fn open_reader(
    cx: &mut TestAppContext,
    doc: Arc<bezel_markdown::Doc>,
) -> (Entity<SnapshotView>, &mut VisualTestContext) {
    let (sender, receiver) = mpsc::sync_channel(256);
    let (host, cx) = cx.add_window_view(|window, cx| {
        let snapshot = cx.new(|cx| {
            fixture_view(
                window,
                cx,
                sender,
                7,
                browser::State {
                    surface: browser::Surface::Workspace,
                    ..Default::default()
                },
            )
        });
        let content = agent_spinner::window_root(snapshot.clone(), window, cx).into();
        Window_ { snapshot, content }
    });
    cx.simulate_resize(size(px(900.), px(700.)));
    let snapshot = host.read_with(cx, |host, _| host.snapshot.clone());
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            stage(view, window, cx);
            view.browser_state
                .readers
                .insert("pane-a".into(), published(doc, 1));
            cx.notify();
        })
    });
    draw(cx);
    draw(cx);
    receiver.try_iter().for_each(drop);
    crate::tmux_snapshot::fit_test_support::settle(&snapshot, cx, &receiver);
    std::mem::forget(receiver);
    (snapshot, cx)
}

fn reader_renders(snapshot: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> usize {
    cx.update(|_, cx| {
        let body = snapshot.read(cx).reader_body("pane-a").unwrap();
        body.read(cx).renders
    })
}

/// A terminal publication: a new frame, and `SnapshotView` notified.
fn terminal_frame(snapshot: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            view.frame = view.frame.clone();
            cx.notify();
        });
        window.draw(cx).clear(cx);
    });
}

/// The press and the release that bracket a drag still draw the whole
/// window once each: GPUI refreshes every view when a pressed element's
/// active state changes (`Interactivity::paint_mouse_listeners`), and the
/// terminal takes the release (`terminal_release`). So does the first key
/// after the mouse, which switches GPUI's input modality. Every move of the
/// drag, a scroll and a key draw the reader alone.
#[gpui::test]
fn a_drag_a_scroll_and_a_key_in_a_reader_do_not_render_the_terminal(cx: &mut TestAppContext) {
    let (snapshot, cx) = open_reader(cx, long_doc(200));
    let reader = cx.debug_bounds("reader:pane-a").unwrap();
    let start = reader.origin + point(px(60.), px(140.));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    draw(cx);
    let (terminal, body) = (terminal_render::renders(), reader_renders(&snapshot, cx));
    for step in 1..=3 {
        let at = start + point(px(40. * step as f32), px(0.));
        cx.simulate_mouse_move(at, Some(MouseButton::Left), Modifiers::default());
        draw(cx);
    }
    let selected = cx.update(|_, cx| {
        let body = snapshot.read(cx).reader_body("pane-a").unwrap();
        body.read(cx).selection.is_some_and(|s| !s.is_collapsed())
    });
    assert!(selected, "the drag selected text");
    assert_eq!(
        reader_renders(&snapshot, cx),
        body + 3,
        "the reader drew each move"
    );
    assert_eq!(
        terminal_render::renders(),
        terminal,
        "a drag rendered the terminal"
    );
    cx.simulate_mouse_up(
        start + point(px(120.), px(0.)),
        MouseButton::Left,
        Modifiers::default(),
    );
    draw(cx);

    let (terminal, body) = (terminal_render::renders(), reader_renders(&snapshot, cx));
    cx.simulate_event(ScrollWheelEvent {
        position: start,
        delta: ScrollDelta::Pixels(point(px(0.), px(-300.))),
        ..Default::default()
    });
    draw(cx);
    let offset = cx.update(|_, cx| {
        let body = snapshot.read(cx).reader_body("pane-a").unwrap();
        body.read(cx).scroll.offset().y
    });
    assert!(offset < px(0.), "the reader scrolled");
    assert!(
        reader_renders(&snapshot, cx) > body,
        "the reader drew the scroll"
    );
    assert_eq!(
        terminal_render::renders(),
        terminal,
        "a scroll rendered the terminal"
    );

    // The first key after the mouse switches GPUI's input modality, which
    // refreshes the window once.
    cx.simulate_keystrokes("down");
    draw(cx);
    let (terminal, body) = (terminal_render::renders(), reader_renders(&snapshot, cx));
    cx.simulate_keystrokes("down");
    draw(cx);
    assert!(
        reader_renders(&snapshot, cx) > body,
        "the reader drew the key"
    );
    assert_eq!(
        terminal_render::renders(),
        terminal,
        "a key rendered the terminal"
    );

    // The control: the same window renders the terminal for a terminal frame.
    terminal_frame(&snapshot, cx);
    assert_eq!(terminal_render::renders(), terminal + 1);
}

fn a_terminal_frame_leaves_the_reader(cx: &mut TestAppContext, lines: usize) {
    let (snapshot, cx) = open_reader(cx, long_doc(lines));
    let (terminal, body) = (terminal_render::renders(), reader_renders(&snapshot, cx));
    for _ in 0..5 {
        terminal_frame(&snapshot, cx);
    }
    assert_eq!(
        terminal_render::renders(),
        terminal + 5,
        "the terminal drew its frames"
    );
    assert_eq!(
        reader_renders(&snapshot, cx),
        body,
        "a terminal frame rendered the reader"
    );
    assert!(
        cx.debug_bounds("reader:pane-a").is_some(),
        "the reader is still painted"
    );

    // A new publication of the file renders it once, on that frame.
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            view.browser_state
                .readers
                .insert("pane-a".into(), published(long_doc(3), 2));
            cx.notify();
        });
        window.draw(cx).clear(cx);
    });
    assert_eq!(
        reader_renders(&snapshot, cx),
        body + 1,
        "a reload renders once"
    );
    terminal_frame(&snapshot, cx);
    assert_eq!(
        reader_renders(&snapshot, cx),
        body + 1,
        "and is replayed after"
    );
}

#[gpui::test]
fn a_terminal_frame_does_not_render_the_reader(cx: &mut TestAppContext) {
    a_terminal_frame_leaves_the_reader(cx, 20);
}

/// The budget for long content: a terminal frame costs a 20,000-line reader
/// no render at all.
#[gpui::test]
fn a_terminal_frame_does_not_render_a_20000_line_reader(cx: &mut TestAppContext) {
    a_terminal_frame_leaves_the_reader(cx, 20_000);
}
