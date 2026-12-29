//! The dialogs a capture can open over its window, once its terminal has a
//! size.
use super::{SnapshotView, browser};
#[path = "visual_capture_sessions.rs"]
mod sessions;
use crate::tmux_snapshot::pane_actions::Target;
use gpui::*;

/// The close-pane card on the selected pane, its rename panel and menu, the
/// New agent form, the address panel of `+browser`'s pane, the palette, the theme
/// list, and the machine dialogs: add, list, edit and remove. `dragging`: the
/// selected pane carried over another one; `undo`: the notice after that.
const DIALOGS: [&str; 13] = [
    "closing",
    "rename",
    "pane-menu",
    "new-agent",
    "address",
    "commands",
    "themes",
    "machines",
    "machine-add",
    "machine-edit",
    "machine-remove",
    "dragging",
    "undo",
];

pub(super) fn any(extras: &[&str]) -> bool {
    (extras.iter()).any(|extra| DIALOGS.contains(extra) || sessions::EXTRAS.contains(extra))
}

pub(super) fn open(
    view: &mut SnapshotView,
    extras: &[&str],
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    view.browser_state.pane_actions =
        view.browser_state
            .selected_pane
            .clone()
            .map(|id| browser::PaneActions {
                token: "capture".into(),
                id,
                zoomed: false,
            });
    for extra in extras {
        match *extra {
            extra if sessions::EXTRAS.contains(&extra) => sessions::open(view, extra, window, cx),
            "closing" => {
                if let Some(target) = Target::capture(&view.browser_state) {
                    view.begin_pane_close(target, window, cx);
                }
            }
            "rename" => {
                view.open_pane_actions(window, cx);
                view.edit_pane_name(window, cx);
            }
            "undo" => view.pane_move_toast("Swapped server and editor", true, cx),
            "dragging" => drag(view, window, cx),
            "pane-menu" => view.open_pane_actions(window, cx),
            "address" => {
                let pane = view.browser_state.browser_controls.keys().next().cloned();
                if let Some(pane) = pane {
                    view.open_browser_address(pane, window, cx);
                }
            }
            _ => view.open_picker_for_capture(extra, window, cx),
        }
    }
}

/// Carries the selected pane by its header onto the middle of another one.
fn drag(view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    let Some((canvas, _)) = view.input_geometry else {
        return;
    };
    let cards = view.pane_move_cards_for_test();
    let selected = view.browser_state.selected_pane.clone();
    let (Some((source, from)), Some((_, to))) = (
        cards.iter().find(|(id, _)| Some(id) == selected.as_ref()),
        cards.iter().find(|(id, _)| Some(id) != selected.as_ref()),
    ) else {
        return;
    };
    view.browser_state.input_ready = true;
    view.browser_state.input_targets = cards
        .iter()
        .map(|(id, _)| crate::tmux_snapshot::pending_input::Target {
            id: id.clone(),
            token: id.clone(),
        })
        .collect();
    let press = MouseDownEvent {
        button: MouseButton::Left,
        position: canvas.origin + from.origin + point(px(60.), px(12.)),
        modifiers: Modifiers::default(),
        click_count: 1,
        first_mouse: false,
    };
    view.pane_move_press(source, &press, cx);
    view.pane_move_pointer(press.position + point(px(6.), px(0.)), window, cx);
    view.pane_move_pointer(canvas.origin + to.center(), window, cx);
}
