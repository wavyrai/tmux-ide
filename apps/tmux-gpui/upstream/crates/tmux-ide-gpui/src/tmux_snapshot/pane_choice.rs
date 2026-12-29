//! Choosing another pane is possible when typing is not: while the selected
//! pane is scrolled up, and while a pane chosen before is on its way. Typing
//! keeps its own gate (`input_gate.rs`): keys wait for the chosen pane, or are
//! refused with a notice.
use super::{SnapshotView, browser::Surface, browser_ui::Selection, hit_regions};
use gpui::{Context, Pixels, Point, Window};

/// Said in the pane when it is scrolled up and refused a key.
pub(super) const NOT_SENT_SCROLLED_UP: &str = "Not sent. Choose Back to live, then type again.";

/// Where the panes were when the window last drew them.
#[derive(PartialEq)]
pub(super) struct Layout {
    regions: Vec<hit_regions::Region>,
    canvas: (u16, u16),
}

impl SnapshotView {
    fn layout(&self) -> Option<Layout> {
        let frame = self.frame.as_ref()?.view();
        Some(Layout {
            regions: self.browser_state.regions.clone(),
            canvas: (frame.width(), frame.height()),
        })
    }
    /// The panes shown now are drawn.
    pub(super) fn record_painted_layout(&mut self) {
        let painted = hit_regions::is_painted(self.frame.as_ref(), self.painted_frame.as_ref());
        self.painted_layout = painted.then(|| self.layout()).flatten();
    }
    /// Every pane is where the user sees it; what the panes show may differ.
    fn layout_as_painted(&self) -> bool {
        hit_regions::is_painted(self.frame.as_ref(), self.painted_frame.as_ref())
            || (self.painted_layout.is_some() && self.painted_layout == self.layout())
    }
    /// Another pane of the window can be chosen.
    pub(super) fn pane_choice_ready(&self) -> bool {
        let state = &self.browser_state;
        self.terminal_input_ready()
            || (!state.retained_preview
                && !self.stream_in_doubt()
                && state.reconnect_attempt.is_none()
                && state.surface == Surface::Workspace
                && state.selected_pane.is_some()
                && self.frame.is_some()
                && self.browser_commands.is_some()
                && self.presence.ready()
                && self.divider.is_none()
                && !self.resize_gesture.busy()
                && self.picker.is_none()
                && self.pane_actions.is_none()
                && self.session_edit.is_none()
                && self.session_tabs.pending.is_none()
                && (state.history_offset > 0 || self.typing.awaits_pane(self.browser_request)))
    }
    /// A plain click where typing is not possible. Whether it chose a pane.
    pub(super) fn click_chooses_pane(
        &mut self,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.pane_choice_ready() || !self.layout_as_painted() {
            return false;
        }
        let state = &self.browser_state;
        let frame = self.frame.as_ref().map(|frame| frame.view());
        if !hit_regions::valid_view(&state.regions, frame, &state.panes) {
            return false;
        }
        let (Some((bounds, _)), Some(width)) = (self.input_geometry, self.input_cell_width) else {
            return false;
        };
        let Some(point) = self.terminal_point(position) else {
            return false;
        };
        let Some(id) = hit_regions::hit(
            &self.browser_state.regions,
            f32::from(point.x),
            f32::from(point.y),
            width,
            self.terminal_height(),
        )
        .filter(|_| bounds.contains(&position))
        .map(str::to_owned) else {
            return false;
        };
        if self.browser_state.selected_pane.as_ref() != Some(&id) {
            // As a click on a ready terminal: it ends any block.
            self.clear_input_latch();
            self.select(Selection::Pane(id), window, cx);
            return true;
        }
        // The second click of a double click: the pane is on its way, and what
        // was typed for it still waits.
        let on_its_way =
            self.browser_state.request != self.browser_request && !self.input_interrupted;
        if on_its_way {
            self.terminal_focus.focus(window, cx);
        }
        on_its_way
    }
    /// The selected pane is scrolled up and refused a key.
    pub(super) fn refused_scrolled_up(&self) -> bool {
        self.input_interrupted && self.typing.key_unsent() && self.historical_selection_ready()
    }
}
