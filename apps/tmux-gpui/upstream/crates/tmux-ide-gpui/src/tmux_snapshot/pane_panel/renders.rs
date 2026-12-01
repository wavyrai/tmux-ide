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
    let (snapshot, receiver, cx) = open_reader_sending(cx, doc);
    std::mem::forget(receiver);
    (snapshot, cx)
}

/// [`open_reader`], with the receiver of what the window sends.
fn open_reader_sending(
    cx: &mut TestAppContext,
    doc: Arc<bezel_markdown::Doc>,
) -> (
    Entity<SnapshotView>,
    mpsc::Receiver<browser::Command>,
    &mut VisualTestContext,
) {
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
    (snapshot, receiver, cx)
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

/// An appearance whose colours differ from the default theme's.
fn other_appearance() -> crate::tmux_snapshot::appearance::Appearance {
    serde_json::from_value(serde_json::json!({
        "selected": "paper", "system": "light",
        "theme": {"canvas": 0xfafafa, "background": 0xffffff, "foreground": 0x111111,
            "cursor": 0x111111, "surface": 0xeeeeee, "active": 0xdddddd, "muted": 0x777777,
            "accent": 0x3366ff, "palette": vec![0x808080; 256]},
        "options": [{"id": "paper", "name": "Paper"}], "error": null
    }))
    .unwrap()
}

fn body(
    snapshot: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
) -> Entity<crate::tmux_snapshot::reader::view::ReaderPane> {
    cx.update(|_, cx| snapshot.read(cx).reader_body("pane-a").unwrap())
}

/// A new appearance with the same publication draws the reader in it
/// (review R9): the reader no longer reads the theme on every frame.
#[gpui::test]
fn a_theme_change_redraws_the_reader_in_it(cx: &mut TestAppContext) {
    let (snapshot, cx) = open_reader(cx, long_doc(20));
    let before = reader_renders(&snapshot, cx);
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            view.browser_state.appearance = Some(other_appearance());
            cx.notify();
        });
        window.draw(cx).clear(cx);
    });
    let (theme, wanted) = cx.update(|_, cx| {
        let view = snapshot.read(cx);
        let theme = view.reader_body("pane-a").unwrap().read(cx).theme.clone();
        (theme, view.theme())
    });
    assert_ne!(
        Some(&wanted),
        Some(&Theme::default()),
        "the fixture changes nothing"
    );
    assert_eq!(theme, Some(wanted), "the reader kept the old theme");
    assert_eq!(reader_renders(&snapshot, cx), before + 1);
}

/// A reload clears the selection and says "Updated just now" (review R11,
/// R12).
#[gpui::test]
fn a_reload_clears_the_selection_and_notes_the_update(cx: &mut TestAppContext) {
    let (snapshot, cx) = open_reader(cx, long_doc(20));
    let pane = body(&snapshot, cx);
    cx.update(|_, cx| {
        pane.update(cx, |pane, _| {
            pane.selection = Some(bezel_markdown::Selection::new(
                bezel_markdown::Cursor::new(1, bezel_markdown::Part::Body, 0),
                bezel_markdown::Cursor::new(1, bezel_markdown::Part::Body, 4),
            ));
            assert!(pane.updated_at.is_none());
        })
    });
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            view.browser_state
                .readers
                .insert("pane-a".into(), published(long_doc(21), 2));
            cx.notify();
        });
        window.draw(cx).clear(cx);
    });
    cx.update(|_, cx| {
        let pane = pane.read(cx);
        assert!(pane.selection.is_none(), "a reload kept the selection");
        assert!(pane.updated_at.is_some(), "no \"Updated just now\"");
    });
}

/// A publication taken on the key path, by a key the reader does not use,
/// is drawn on the next frame (review R14).
#[gpui::test]
fn a_reload_taken_by_a_key_is_drawn_on_the_next_frame(cx: &mut TestAppContext) {
    let (snapshot, cx) = open_reader(cx, long_doc(20));
    let before = reader_renders(&snapshot, cx);
    let reload = published(long_doc(21), 2);
    let key = crate::tmux_snapshot::fit_test_support::key_down("cmd-k");
    cx.update(|window, cx| {
        snapshot.update(cx, |view, cx| {
            view.browser_state
                .readers
                .insert("pane-a".into(), reload.clone());
            assert!(!view.panel_key(&key, window, cx), "the reader used cmd-k");
        })
    });
    draw(cx);
    assert_eq!(
        reader_renders(&snapshot, cx),
        before + 1,
        "the reload was not drawn"
    );
    let pane = body(&snapshot, cx);
    let shown = cx.update(|_, cx| pane.read(cx).published.clone());
    assert!(shown.is_some_and(|shown| Arc::ptr_eq(&shown, &reload)));
}

/// Esc in the find field closes find and gives the keyboard back to the
/// terminal's focus, where the reader's keys arrive (review F3).
#[gpui::test]
fn escape_in_find_returns_the_keyboard_to_the_reader(cx: &mut TestAppContext) {
    let (snapshot, cx) = open_reader(cx, long_doc(20));
    cx.simulate_keystrokes("cmd-f");
    draw(cx);
    assert!(snapshot.read_with(cx, |view, _| view.reader_find_open()));
    cx.update(|window, cx| {
        assert!(
            !snapshot.read(cx).terminal_focus.is_focused(window),
            "find has the keyboard"
        );
    });
    cx.simulate_keystrokes("escape");
    assert!(!snapshot.read_with(cx, |view, _| view.reader_find_open()));
    cx.update(|window, cx| {
        assert!(
            snapshot.read(cx).terminal_focus.is_focused(window),
            "the focus stayed in find"
        );
    });
}

/// The reader's find field keeps the focus while the selection moves to a
/// terminal pane: nothing typed in it reaches that pane (review round 2,
/// item 4).
#[gpui::test]
fn keys_in_the_find_field_never_reach_the_pane_selected_after_it(cx: &mut TestAppContext) {
    let (snapshot, receiver, cx) = open_reader_sending(cx, long_doc(20));
    cx.simulate_keystrokes("cmd-f");
    draw(cx);
    assert!(snapshot.read_with(cx, |view, _| view.reader_find_open()));
    two_panes(&snapshot, cx);
    draw(cx);
    cx.update(|window, cx| {
        assert!(
            !snapshot.read(cx).terminal_focus.is_focused(window),
            "find has the keyboard"
        );
    });
    // Enter and Esc are the find field's own keys (Esc closes find), and
    // Tab moves the focus on to the next tab stop.
    let keys = "enter backspace ctrl-c up cmd-v q";
    assert_eq!(typed(&snapshot, &receiver, cx, keys), Vec::<String>::new());
}

/// The reader's find field keeps the focus while the reader goes away:
/// nothing typed in it reaches the reader pane's own program.
#[gpui::test]
fn keys_in_the_find_field_never_reach_the_pane_when_the_reader_goes(cx: &mut TestAppContext) {
    let (snapshot, receiver, cx) = open_reader_sending(cx, long_doc(20));
    cx.simulate_keystrokes("cmd-f");
    draw(cx);
    snapshot.update(cx, |view, cx| {
        view.browser_state.readers.clear();
        cx.notify();
    });
    draw(cx);
    assert!(!snapshot.read_with(cx, |view, _| view.panel_owns_input()));
    assert_eq!(
        typed(&snapshot, &receiver, cx, FIELD_KEYS),
        Vec::<String>::new()
    );
}
