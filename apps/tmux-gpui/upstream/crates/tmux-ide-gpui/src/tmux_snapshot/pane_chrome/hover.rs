//! Which pane the pointer is over (#1028): a pane that isn't the selected one
//! shows its header's buttons only then. The title and the buttons are
//! siblings that each take the pointer, so no hover group spans them, and
//! the pane under both is worked out from the pointer's place instead.
use super::*;

impl SnapshotView {
    /// Whether `pane`'s header shows its buttons. Hidden ones keep their
    /// place and their node in the accessibility tree.
    pub(in crate::tmux_snapshot) fn header_buttons_shown(&self, pane: &str) -> bool {
        self.browser_state.selected_pane.as_deref() == Some(pane)
            || self.pointer.over.as_deref() == Some(pane)
            || self.pane_close_open_for(pane)
    }

    /// Follows the pointer over the panes. It renders again only when the
    /// pointer crosses from one pane to another.
    pub(in crate::tmux_snapshot) fn pane_hover(
        &self,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let layout = self.card_layout(width)?;
        let view = cx.entity().downgrade();
        let track = canvas(
            |_, _, _| (),
            move |bounds, (), window, _| {
                let left = view.clone();
                window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                    // A drag keeps the pane it began in: no buttons come and
                    // go under a selection or a divider.
                    if phase != DispatchPhase::Capture || event.pressed_button.is_some() {
                        return;
                    }
                    let at = event.position - bounds.origin;
                    let over = bounds.contains(&event.position).then(|| {
                        let mut panes = layout.regions.iter();
                        panes.find(|r| layout.card_in(r, bounds.size).contains(&at))
                    });
                    let over = over.flatten().map(|r| r.id.as_str());
                    set_over(&view, over, cx);
                });
                window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx| {
                    if phase == DispatchPhase::Capture {
                        set_over(&left, None, cx);
                    }
                });
            },
        );
        Some(track.absolute().inset_0().into_any_element())
    }
}

fn set_over(view: &WeakEntity<SnapshotView>, over: Option<&str>, cx: &mut App) {
    let _ = view.update(cx, |view, cx| {
        if view.pointer.over.as_deref() != over {
            view.pointer.over = over.map(str::to_owned);
            cx.notify();
        }
    });
}
