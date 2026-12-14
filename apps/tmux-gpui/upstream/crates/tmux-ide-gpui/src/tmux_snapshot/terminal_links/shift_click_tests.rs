//! Shift+click opens a terminal link on release, as the TUI does (#889).
//! Shift+drag still selects, and Shift never reaches a mouse-reporting program.
use super::native_link_fixture_tests::prepare;
use super::*;
const LINK: (u16, u16) = (5, 2);
const LINK_URL: &str = "https://example.invalid/a(b)";

fn shift() -> Modifiers {
    Modifiers {
        shift: true,
        ..Default::default()
    }
}

fn press(
    view: &mut SnapshotView,
    (column, row): (u16, u16),
    modifiers: Modifiers,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    let event = MouseDownEvent {
        button: MouseButton::Left,
        position: view.test_cell_point(f32::from(column) + 0.5, f32::from(row) + 0.5),
        modifiers,
        click_count: 1,
        ..Default::default()
    };
    view.terminal_click(&event, window, cx);
}

fn drag(
    view: &mut SnapshotView,
    (column, row): (u16, u16),
    modifiers: Modifiers,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    let event = MouseMoveEvent {
        position: view.test_cell_point(f32::from(column) + 0.5, f32::from(row) + 0.5),
        pressed_button: Some(MouseButton::Left),
        modifiers,
    };
    view.terminal_drag(&event, window, cx);
}

fn release(
    view: &mut SnapshotView,
    (column, row): (u16, u16),
    modifiers: Modifiers,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    let event = MouseUpEvent {
        button: MouseButton::Left,
        position: view.test_cell_point(f32::from(column) + 0.5, f32::from(row) + 0.5),
        modifiers,
        click_count: 1,
    };
    view.terminal_release(&event, window, cx);
}

/// Runs `gesture` on a freshly prepared view, in a mouse-reporting pane when
/// `mouse` is set, and returns the URL the app opened, if any. Shift never
/// reaches the program, so the bridge must receive nothing.
fn shift_gesture(
    cx: &mut TestAppContext,
    mouse: Option<decode::MouseProtocol>,
    gesture: impl FnOnce(&mut SnapshotView, &mut Window, &mut Context<SnapshotView>),
) -> Option<String> {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            prepare(view, cx);
            if let Some(protocol) = mouse {
                view.browser_state.pointer_modes = Some(decode::PointerModes {
                    protocol,
                    encoding: decode::MouseEncoding::Sgr,
                    alternate: true,
                });
            }
            receiver.try_iter().for_each(drop);
            gesture(view, window, cx);
            assert!(
                receiver.try_recv().is_err(),
                "a Shift gesture must not reach the program"
            );
        });
    });
    cx.opened_url()
}

/// Each mode gets its own test and so its own context: the test platform
/// never clears the URL it last opened.
fn shift_click_opens_on_release(cx: &mut TestAppContext, mouse: Option<decode::MouseProtocol>) {
    let opened = shift_gesture(cx, mouse, |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        assert!(
            view.selection.is_some(),
            "the press starts a selection, not an open"
        );
        release(view, LINK, shift(), window, cx);
        assert!(view.selection.is_none(), "the click leaves no selection");
    });
    assert_eq!(opened.as_deref(), Some(LINK_URL), "{mouse:?}");
}

#[gpui::test]
fn shift_click_on_a_link_opens_it_on_release(cx: &mut TestAppContext) {
    shift_click_opens_on_release(cx, None);
}

#[gpui::test]
fn shift_click_on_a_link_opens_it_on_release_under_vt200_mouse(cx: &mut TestAppContext) {
    shift_click_opens_on_release(cx, Some(decode::MouseProtocol::Vt200));
}

#[gpui::test]
fn shift_click_on_a_link_opens_it_on_release_under_any_mouse(cx: &mut TestAppContext) {
    shift_click_opens_on_release(cx, Some(decode::MouseProtocol::Any));
}

#[gpui::test]
fn a_plain_click_on_a_link_opens_nothing(cx: &mut TestAppContext) {
    let opened = shift_gesture(cx, None, |view, window, cx| {
        press(view, LINK, Modifiers::default(), window, cx);
        release(view, LINK, Modifiers::default(), window, cx);
        assert!(view.selection.is_none(), "an empty selection is cleared");
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn shift_release_in_another_cell_without_a_drag_does_not_open(cx: &mut TestAppContext) {
    let opened = shift_gesture(cx, None, |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        release(view, (12, 2), shift(), window, cx);
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn shift_click_opens_when_shift_is_let_go_before_the_button(cx: &mut TestAppContext) {
    let opened = shift_gesture(cx, Some(decode::MouseProtocol::Any), |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        release(view, LINK, Modifiers::default(), window, cx);
    });
    assert_eq!(opened.as_deref(), Some(LINK_URL));
}

#[gpui::test]
fn shift_drag_from_a_link_selects_and_does_not_open(cx: &mut TestAppContext) {
    let opened = shift_gesture(cx, Some(decode::MouseProtocol::Any), |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        drag(view, (12, 2), shift(), window, cx);
        release(view, (12, 2), shift(), window, cx);
        assert!(
            view.selection.as_ref().is_some_and(|s| !s.empty()),
            "Shift+drag selects"
        );
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn shift_drag_that_returns_to_the_press_cell_does_not_open(cx: &mut TestAppContext) {
    let opened = shift_gesture(cx, None, |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        drag(view, (12, 2), shift(), window, cx);
        drag(view, LINK, shift(), window, cx);
        release(view, LINK, shift(), window, cx);
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn only_the_left_release_of_an_unbroken_press_opens(cx: &mut TestAppContext) {
    let other_button = shift_gesture(cx, None, |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        let event = MouseUpEvent {
            button: MouseButton::Right,
            position: view.test_cell_point(f32::from(LINK.0) + 0.5, f32::from(LINK.1) + 0.5),
            modifiers: shift(),
            click_count: 1,
        };
        view.terminal_release(&event, window, cx);
    });
    assert!(other_button.is_none(), "a right-button release");
    let lost_press = shift_gesture(cx, None, |view, window, cx| {
        press(view, LINK, shift(), window, cx);
        // A move with no button down: the press ended where the app could not see it.
        let event = MouseMoveEvent {
            position: view.test_cell_point(f32::from(LINK.0) + 0.5, f32::from(LINK.1) + 0.5),
            pressed_button: None,
            modifiers: shift(),
        };
        view.terminal_drag(&event, window, cx);
        release(view, LINK, shift(), window, cx);
    });
    assert!(lost_press.is_none(), "a release after the press was lost");
}

#[gpui::test]
fn shift_release_left_of_the_pane_does_not_open_a_column_0_link(cx: &mut TestAppContext) {
    // A release outside the pane arrives through `on_mouse_up_out` with its
    // real position. Left of column 0 the cell column would floor to 0.
    let opened = shift_gesture(cx, None, |view, window, cx| {
        assert_eq!(
            view.terminal_web_link(view.test_cell_point(0.5, 2.5))
                .as_deref(),
            Some(LINK_URL),
            "the fixture link starts in column 0"
        );
        press(view, (0, 2), shift(), window, cx);
        let event = MouseUpEvent {
            button: MouseButton::Left,
            position: view.test_cell_point(-0.5, 2.5),
            modifiers: shift(),
            click_count: 1,
        };
        view.terminal_release(&event, window, cx);
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn shift_click_where_there_is_no_link_is_unchanged(cx: &mut TestAppContext) {
    // (5, 8) is a file: URL, which is never opened.
    let opened = shift_gesture(cx, Some(decode::MouseProtocol::Any), |view, window, cx| {
        assert!(
            view.terminal_web_link(view.test_cell_point(5.5, 8.5))
                .is_none()
        );
        press(view, (5, 8), shift(), window, cx);
        assert!(view.selection.is_some(), "Shift starts a local selection");
        release(view, (5, 8), shift(), window, cx);
        assert!(view.selection.is_none(), "an empty selection is cleared");
        press(view, (5, 8), shift(), window, cx);
        drag(view, (12, 8), shift(), window, cx);
        release(view, (12, 8), shift(), window, cx);
        assert!(view.selection.as_ref().is_some_and(|s| !s.empty()));
    });
    assert!(opened.is_none());
}

#[gpui::test]
fn shift_with_another_modifier_does_not_open(cx: &mut TestAppContext) {
    for modifiers in [
        Modifiers {
            platform: true,
            ..shift()
        },
        Modifiers {
            control: true,
            ..shift()
        },
        Modifiers {
            alt: true,
            ..shift()
        },
    ] {
        let opened = shift_gesture(cx, None, |view, window, cx| {
            press(view, LINK, modifiers, window, cx);
            release(view, LINK, modifiers, window, cx);
        });
        assert!(opened.is_none(), "{modifiers:?}");
    }
}

#[test]
fn keyboard_shortcuts_list_shift_click_for_links() {
    let reference = crate::tmux_snapshot::picker::reference::SHORTCUTS.join("\n");
    assert!(
        reference.contains("Terminal links · Cmd-click / Ctrl-click / Shift-click"),
        "{reference}"
    );
}
