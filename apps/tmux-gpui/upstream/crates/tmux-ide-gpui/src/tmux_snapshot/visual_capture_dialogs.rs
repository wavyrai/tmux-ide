//! The dialogs a capture can open over its window, once its terminal has a
//! size.
use super::{SnapshotView, browser};
use crate::tmux_snapshot::pane_actions::Target;
use gpui::*;

/// The close-pane card on the selected pane, its rename panel and menu, the
/// New agent form, the address panel of `+browser`'s pane, the palette, the theme
/// list, and the machine dialogs: add, list, edit and remove.
const DIALOGS: [&str; 11] = [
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
];

pub(super) fn any(extras: &[&str]) -> bool {
    extras.iter().any(|extra| DIALOGS.contains(extra))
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
            "closing" => {
                if let Some(target) = Target::capture(&view.browser_state) {
                    view.begin_pane_close(target, window, cx);
                }
            }
            "rename" => {
                view.open_pane_actions(window, cx);
                view.edit_pane_name(window, cx);
            }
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
