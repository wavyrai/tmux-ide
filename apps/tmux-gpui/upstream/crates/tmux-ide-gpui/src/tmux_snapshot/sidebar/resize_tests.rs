#![allow(clippy::unwrap_used)]
use super::super::tests::make_view;
use super::*;
use crate::tmux_snapshot::{browser, fit_test_support::settle, keys};
use core::prelude::v1::test;
use gpui::{Modifiers, TestAppContext, VisualTestContext};
use std::sync::mpsc;

struct Folder(PathBuf);
impl Folder {
    /// A configuration folder of the test's own, never the user's.
    fn new(name: &str) -> Self {
        let folder =
            std::env::temp_dir().join(format!("tmux-ide-sidebar-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        Self(folder)
    }
    fn file(&self) -> PathBuf {
        self.0.join("gpui-sidebar.json")
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn the_width_shown_leaves_the_content_its_room() {
    assert_eq!(shown(275., 1200.), 275.);
    assert_eq!(shown(100., 1200.), 240.);
    assert_eq!(shown(900., 1200.), 520.);
    assert_eq!(shown(520., 700.), 380.);
    // Too narrow for both: the sidebar keeps its least.
    assert_eq!(shown(275., 500.), 240.);
}

#[test]
fn a_missing_or_bad_file_opens_at_the_default_width() {
    let folder = Folder::new("bad");
    let width = || Resize::load(Some(folder.file())).width;
    assert_eq!(width(), 275.);
    for bad in [
        "",
        "300",
        r#"{"version":2,"width":300}"#,
        r#"{"version":1,"width":9000}"#,
        r#"{"version":1,"width":null}"#,
        r#"{"version":1,"width":300,"more":1}"#,
    ] {
        std::fs::write(folder.file(), bad).unwrap();
        assert_eq!(width(), 275., "{bad}");
    }
    std::fs::write(folder.file(), r#"{"version":1,"width":300}"#).unwrap();
    assert_eq!(width(), 300.);
    write(&folder.file(), 341.).unwrap();
    assert_eq!(width(), 341.);
    assert_eq!(std::fs::read_dir(&folder.0).unwrap().count(), 1);
}

fn draw(cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.draw(cx).clear(cx));
}

fn sidebar(cx: &mut VisualTestContext) -> f32 {
    draw(cx);
    let sidebar = cx.debug_bounds("tmux-sidebar-viewport").unwrap();
    let panes = cx.debug_bounds("tmux-workspace-content").unwrap();
    assert_eq!(sidebar.right(), panes.left());
    f32::from(sidebar.size.width)
}

/// The edge follows the pointer to its limits, tmux hears of it only after
/// the release, and the next window opens at that width.
#[gpui::test]
fn dragging_the_edge_resizes_tmux_once_and_is_remembered(cx: &mut TestAppContext) {
    let folder = Folder::new("drag");
    let (sender, receiver) = mpsc::sync_channel(256);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.sidebar_resize = Resize::load(Some(folder.file()));
        view
    });
    cx.simulate_resize(size(px(1200.), px(700.)));
    assert_eq!(sidebar(cx), 275.);
    receiver.try_iter().for_each(drop);
    settle(&view, cx, &receiver);
    let handle = cx.debug_bounds("sidebar-width").unwrap();
    let start = handle.center();
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    for (by, width) in [(45., 320.), (900., 520.), (-200., 240.), (65., 340.)] {
        draw(cx);
        cx.simulate_mouse_move(
            start + point(px(by), px(0.)),
            Some(MouseButton::Left),
            Modifiers::default(),
        );
        assert_eq!(sidebar(cx), width);
    }
    let resized = |c: &browser::Command| {
        matches!(
            c,
            browser::Command::Input {
                input: keys::Input::Resize { .. },
                ..
            }
        )
    };
    std::thread::sleep(std::time::Duration::from_millis(200));
    draw(cx);
    assert!(!receiver.try_iter().any(|c| resized(&c)), "still held");
    assert!(!folder.file().exists(), "written on release");
    cx.simulate_mouse_up(
        start + point(px(65.), px(0.)),
        MouseButton::Left,
        Modifiers::default(),
    );
    let expected = view.read_with(cx, |view, _| view.test_fitted_grid());
    assert_eq!(settle(&view, cx, &receiver), expected);
    cx.run_until_parked();
    assert_eq!(Resize::load(Some(folder.file())).width, 340.);
    // Released, the pointer moves nothing.
    cx.simulate_mouse_move(point(px(400.), px(300.)), None, Modifiers::default());
    assert_eq!(sidebar(cx), 340.);
}

/// A narrow window shows less of a wide sidebar and forgets nothing.
#[gpui::test]
fn a_narrow_window_clamps_the_width_shown_not_the_one_saved(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(256);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    view.update(cx, |view, _| view.sidebar_resize.set_width(500.));
    for (window, width) in [(1200., 500.), (700., 380.), (1200., 500.)] {
        cx.simulate_resize(size(px(window), px(700.)));
        assert_eq!(sidebar(cx), width, "{window}");
    }
}

#[gpui::test]
fn arrow_keys_on_the_handle_move_the_edge_and_save_it(cx: &mut TestAppContext) {
    let folder = Folder::new("keys");
    let (sender, _receiver) = mpsc::sync_channel(256);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.sidebar_resize = Resize::load(Some(folder.file()));
        view
    });
    cx.simulate_resize(size(px(1200.), px(700.)));
    draw(cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.nudge_sidebar_edge(true, window, cx);
            view.nudge_sidebar_edge(true, window, cx);
            view.nudge_sidebar_edge(false, window, cx);
        });
    });
    assert_eq!(sidebar(cx), 283.);
    cx.run_until_parked();
    assert_eq!(Resize::load(Some(folder.file())).width, 283.);
}

/// How a drag can lose its mouse-up.
#[derive(Clone, Copy, Debug)]
enum Lost {
    Hidden,
    Focus,
    NarrowHome,
    Session,
}

/// Whatever takes the edge from under a held button ends the drag. If it
/// didn't, tmux would get no new size for as long as the window is open.
#[gpui::test]
fn a_drag_that_loses_its_mouse_up_ends_and_tmux_is_resized_again(cx: &mut TestAppContext) {
    for lost in [Lost::Hidden, Lost::Focus, Lost::NarrowHome, Lost::Session] {
        let folder = Folder::new(&format!("lost-{lost:?}"));
        let (sender, receiver) = mpsc::sync_channel(256);
        let (view, cx) = cx.add_window_view(|window, cx| {
            let mut view = make_view(window, cx, sender);
            view.sidebar_resize = Resize::load(Some(folder.file()));
            view
        });
        cx.simulate_resize(size(px(1200.), px(700.)));
        draw(cx);
        let start = cx.debug_bounds("sidebar-width").unwrap().center();
        cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
        draw(cx);
        let held = start + point(px(45.), px(0.));
        cx.simulate_mouse_move(held, Some(MouseButton::Left), Modifiers::default());
        assert_eq!(sidebar(cx), 320., "{lost:?}");
        let dragging = |cx: &mut VisualTestContext| {
            view.read_with(cx, |view, _| view.sidebar_resize.dragging())
        };
        assert!(dragging(cx), "{lost:?}");
        match lost {
            Lost::Hidden => cx.simulate_keystrokes("f10"),
            // What the window's activation observer calls.
            Lost::Focus => view.update(cx, |view, cx| view.activation_changed(false, cx)),
            Lost::NarrowHome => {
                view.update(cx, |view, cx| {
                    view.browser_state.surface = browser::Surface::Home;
                    cx.notify();
                });
                cx.simulate_resize(size(px(700.), px(700.)));
            }
            // The sidebar stays, and so does the drag: its mouse-up arrives.
            Lost::Session => cx.update(|window, cx| {
                view.update(cx, |view, cx| {
                    let to =
                        crate::tmux_snapshot::browser_ui::Selection::Session("session-b".into());
                    view.select(to, window, cx);
                });
            }),
        }
        draw(cx);
        assert_eq!(dragging(cx), matches!(lost, Lost::Session), "{lost:?}");
        cx.simulate_mouse_up(held, MouseButton::Left, Modifiers::default());
        cx.run_until_parked();
        assert!(!dragging(cx), "{lost:?}");
        // The width asked for is kept, and a release that was seen or that
        // happened elsewhere writes it.
        let saved = matches!(lost, Lost::Focus | Lost::Session);
        assert_eq!(folder.file().exists(), saved, "{lost:?}");
        match lost {
            Lost::Hidden => cx.simulate_keystrokes("f10"),
            Lost::NarrowHome => view.update(cx, |view, cx| {
                view.browser_state.surface = browser::Surface::Workspace;
                cx.notify();
            }),
            Lost::Focus => view.update(cx, |view, cx| view.activation_changed(true, cx)),
            Lost::Session => continue,
        }
        view.update(cx, |view, _| {
            if let Some(revision) = view.presence.queued_active_revision() {
                view.presence.acknowledge(revision);
            }
        });
        cx.simulate_resize(size(px(1100.), px(700.)));
        receiver.try_iter().for_each(drop);
        assert_eq!(sidebar(cx), 320., "{lost:?}");
        let expected = view.read_with(cx, |view, _| view.test_fitted_grid());
        assert_eq!(settle(&view, cx, &receiver), expected, "{lost:?}");
    }
}
