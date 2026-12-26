//! Display labels never become routing identities.
use super::browser::State;
#[path = "agent_icon.rs"]
mod agent_icon;
#[path = "browser_icon.rs"]
pub(super) mod browser_icon;
pub(super) use agent_icon::{kind as pane_kind, path as agent_icon_path};
pub(super) fn selected_title(state: &State) -> Option<String> {
    let selected = state.selected_pane.as_deref()?;
    let pane = state.panes.iter().find(|pane| pane.id == selected)?;
    let label: String = pane
        .label
        .chars()
        .filter(|c| !c.is_control())
        .take(96)
        .collect();
    Some(format!(
        "Selected: {}",
        if label.trim().is_empty() {
            "Pane"
        } else {
            &label
        }
    ))
}
#[cfg(test)]
#[path = "pane_chrome_tests.rs"]
mod tests;

use super::{SnapshotView, browser_ui::Selection, hit_regions};
use crate::lattice;
use gpui::{prelude::*, *};
#[cfg(test)]
use std::sync::Arc;
#[derive(Default)]
pub(super) struct Controls {
    pending: Option<(u64, String, String)>,
    intent: HeaderIntent,
    /// ⌥ was held on the button: a split skips the new-pane picker (#922).
    plain: bool,
}
#[derive(Clone, Copy, Default)]
enum HeaderIntent {
    /// The pane menu: a right-click on the title.
    #[default]
    Menu,
    SplitRight,
    SplitDown,
    Expand,
    Close,
}
mod buttons;
use buttons::BUTTONS;
use buttons::TITLE_HINT;
#[cfg(test)]
use buttons::{button_a11y, face};
/// One header button's hit area. The buttons sit at the header's right end:
/// split right, split down, zoom, close (#1028).
const SLOT: f32 = lattice::size::PANE_BUTTON;
/// Between two buttons.
const SLOT_GAP: f32 = lattice::NUDGE;
/// The room after the last button, before the card's right edge.
const ACTS_PAD: f32 = lattice::SNUG;
/// Where each button sits, counted in slots from the header's right edge.
fn slot(intent: HeaderIntent) -> f32 {
    match intent {
        HeaderIntent::Close => 1.,
        HeaderIntent::Expand => 2.,
        HeaderIntent::SplitDown => 3.,
        HeaderIntent::SplitRight => 4.,
        HeaderIntent::Menu => 0.,
    }
}
/// The width of the last `count` buttons and the room after them.
fn slots_width(count: f32) -> f32 {
    count * SLOT + (count - 1.) * SLOT_GAP + ACTS_PAD
}
/// The width the header's buttons take. A narrow pane keeps zoom and close
/// and drops the splits first, so its title keeps the room it needs.
fn action_width(header: &Header, width: f32) -> f32 {
    let header = f32::from(header.width) * width;
    if !header.is_finite() {
        0.
    } else if header >= 240. {
        slots_width(4.)
    } else if header >= 160. {
        slots_width(2.)
    } else {
        0.
    }
}
const MODE_WIDTH: f32 = 56.;
fn has_mode(header: &Header, width: f32) -> bool {
    width.is_finite()
        && width > 0.
        && header.width >= 14
        && f32::from(header.width) * width >= MODE_WIDTH + 12.
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Header {
    id: String,
    left: u16,
    width: u16,
    // None denotes the app-owned row above the framebuffer.
    row: Option<u16>,
}
fn headers(state: &State) -> Vec<Header> {
    let Some(frame) = state.frame.as_ref() else {
        return Vec::new();
    };
    if state.surface != super::browser::Surface::Workspace
        || frame.view().width() > 1000
        || frame.view().height() > 500
        || frame.view().has_inline_graphics()
        || !hit_regions::valid_view(&state.regions, Some(frame.view()), &state.panes)
    {
        return Vec::new();
    }
    state
        .regions
        .iter()
        .filter_map(|pane| {
            if pane.top == 0 {
                return Some(Header {
                    id: pane.id.clone(),
                    left: pane.left,
                    width: pane.width,
                    row: None,
                });
            }
            // Existing separator projection protects ALL outer rectangles, including
            // status rows, and rejects visible/attributed data in nominal gaps.
            let cells = hit_regions::separator_cells(&pane.id, &state.regions, frame, &state.panes);
            let mut best = (0, 0);
            let mut run = (0, 0);
            for col in pane.left..pane.left + pane.width {
                if cells
                    .iter()
                    .any(|c| !c.vertical && c.row == pane.top - 1 && c.col == col)
                {
                    if run.1 == 0 {
                        run.0 = col;
                    }
                    run.1 += 1;
                    if run.1 > best.1 {
                        best = run;
                    }
                } else {
                    run.1 = 0;
                }
            }
            (best.1 > 0).then(|| Header {
                id: pane.id.clone(),
                left: best.0,
                width: best.1,
                row: Some(pane.top - 1),
            })
        })
        .collect()
}
pub(super) fn label(state: &State, id: &str) -> String {
    state
        .panes
        .iter()
        .find(|p| p.id == id)
        .map(|p| {
            let label: String = p
                .label
                .chars()
                .filter(|c| !c.is_control())
                .take(96)
                .collect();
            if label.trim().is_empty() {
                "Pane".into()
            } else {
                label
            }
        })
        .map(|label| {
            if state.unavailable_panes.iter().any(|p| p == id) {
                format!("{label} — {UNAVAILABLE}")
            } else if let Some((_, note)) = state.faulted_panes.iter().find(|(p, _)| p == id) {
                format!("{label} — {note}")
            } else {
                label
            }
        })
        .unwrap_or_else(|| "Pane".into())
}
/// A pane whose source the daemon closed keeps its last frame, read-only.
pub(super) const UNAVAILABLE: &str = "unavailable";
/// Capability 126: a faulted pane's header note: why its delivery stopped and
/// when the daemon opens it again. Its last frame stays, read-only.
pub(super) fn fault_note(fault: &herdr_client::tmux_stream::PaneFault) -> String {
    use herdr_client::tmux_stream::{PaneFaultReason, PaneHoldWhy};
    let why = match (fault.reason, fault.why) {
        (PaneFaultReason::OpenFailed, _) => "did not open",
        (PaneFaultReason::Held, Some(PaneHoldWhy::TooLarge)) => "too large to read",
        (PaneFaultReason::Held, _) => "failed to read",
        (PaneFaultReason::Backlog, _) => "fell behind",
        (PaneFaultReason::SinkFailed, _) => "delivery failed",
    };
    if fault.retry_in_ms == 0 {
        format!("{UNAVAILABLE}, {why}; reopening")
    } else {
        format!(
            "{UNAVAILABLE}, {why}; trying again in {} s",
            fault.retry_in_ms.div_ceil(1_000)
        )
    }
}
fn current_header(
    view: &SnapshotView,
    request: u64,
    frame: &super::display_frame::DisplayFrame,
    regions: &[hit_regions::Region],
    id: &str,
) -> bool {
    view.browser_request == request
        && view.browser_state.request == request
        && view.presence.ready()
        && view.browser_commands.is_some()
        && view.picker.is_none()
        && view.pane_actions.is_none()
        && view.new_session.is_none()
        && view.selection.is_none()
        && view.divider.is_none()
        && !view.resize_gesture.busy()
        && hit_regions::is_painted(Some(frame), view.frame.as_ref())
        && hit_regions::is_painted(Some(frame), view.painted_frame.as_ref())
        && publication_current(&view.browser_state, request, frame, regions, id)
}
fn publication_current(
    state: &State,
    request: u64,
    frame: &super::display_frame::DisplayFrame,
    regions: &[hit_regions::Region],
    id: &str,
) -> bool {
    state.request == request
        && hit_regions::is_painted(Some(frame), state.frame.as_ref())
        && state.regions == regions
        && hit_regions::valid_view(&state.regions, Some(frame.view()), &state.panes)
        && state.regions.iter().any(|r| r.id == id)
}
/// Header text on the pane's own background, bare and under the hover and
/// selected washes Bezel paints there: Bezel's roles, each moved only as far
/// as it needs to read at 4.5:1 (Bezel's muted misses on a hovered header in
/// Light, its warning on several light presets).
#[derive(Clone, Copy)]
pub(super) struct HeaderInk {
    pub text: Hsla,
    /// An unfocused pane's title (#746 v3: the middle tier).
    pub label: Hsla,
    pub muted: Hsla,
    /// An unfocused pane's buttons at rest: the icon tier, at the contrast
    /// setting's mark ratio.
    pub icon: Hsla,
    pub warning: Hsla,
}
/// With the chip gone, a focused pane's title differs from the others only
/// in its ink and this weight (#746 v3: 500 focused, 400 otherwise).
pub(super) fn title_weight(focused: bool) -> FontWeight {
    if focused {
        FontWeight::MEDIUM
    } else {
        FontWeight::NORMAL
    }
}
/// A pane header's plates: the focused card, the card under its hover and
/// selected washes, and an unfocused card's fill (#746 v3), which a header
/// sits on too.
pub(super) fn header_plates(theme: &crate::config::Theme) -> [u32; 4] {
    let bezel = super::design::palette(theme);
    let plate = bezel.terminal_bg;
    let pack = |c: Hsla| u32::from(Rgba::from(c)) >> 8;
    [
        pack(plate),
        pack(bezel_theme::flatten(bezel.element_hover, plate)),
        pack(bezel_theme::flatten(bezel.card_selected_bg(), plate)),
        pack(super::surfaces::card_fills(theme).1),
    ]
}
/// `color` as a mark in a pane header, such as an agent's state glyph: the
/// contrast setting's mark ratio, a little over, on each of the header's
/// plates, an unfocused card's fill among them (#746).
pub(super) fn header_mark(theme: &crate::config::Theme, color: u32) -> u32 {
    // A little over the ratio, as the chrome's icon tier is (ink::icon_target):
    // an ink that meets it exactly can land just under after 8-bit rounding.
    crate::contrast::ink_on_chrome(
        color,
        header_plates(theme),
        theme.contrast.mark_ratio() + 0.1,
    )
}
pub(super) fn header_ink(theme: &crate::config::Theme) -> HeaderInk {
    let bezel = super::design::palette(theme);
    let plate = bezel.terminal_bg;
    let pack = |c: Hsla| u32::from(Rgba::from(c)) >> 8;
    let plates = header_plates(theme);
    let ink = |c: Hsla| -> Hsla {
        rgb(crate::contrast::ink_on_chrome(
            pack(bezel_theme::flatten(c, plate)),
            plates,
            4.6,
        ))
        .into()
    };
    HeaderInk {
        text: ink(bezel.text),
        label: ink(rgb(super::design::row_label(theme)).into()),
        muted: ink(bezel.text_muted),
        icon: rgb(header_mark(
            theme,
            pack(bezel_theme::flatten(bezel.text_faint, plate)),
        ))
        .into(),
        warning: ink(bezel.warning),
    }
}
impl SnapshotView {
    fn header_mode_visible(&self, header: &Header, width: f32) -> bool {
        has_mode(header, width)
            && self.browser_state.selected_pane.as_ref() == Some(&header.id)
            && (self.browser_state.history_offset > 0
                || (action_width(header, width) == 0.
                    && self
                        .browser_state
                        .pane_actions
                        .as_ref()
                        .is_some_and(|a| a.zoomed)))
    }
    fn header_rect(&self, header: &Header, width: f32) -> Bounds<Pixels> {
        if let Some(mut layout) = self.card_layout(width) {
            if let Some(preview) = self.divider_content_preview() {
                layout = layout.reflow(&preview.regions);
            }
            if let Some(r) = layout.regions.iter().find(|r| r.id == header.id) {
                // The header spans its card as painted: a right-edge card
                // reaches the canvas's right edge, and its controls with it.
                let mut bounds = match self.input_geometry {
                    Some((canvas, _)) => layout.card_in(r, canvas.size),
                    None => layout.card(r),
                };
                bounds.size.height = px(super::pane_cards::HEADER);
                return bounds;
            }
        }
        Bounds::new(
            point(
                px(f32::from(header.left) * width),
                px(header
                    .row
                    .map_or(0., |r| f32::from(r) * self.terminal_height())),
            ),
            size(
                px(f32::from(header.width) * width),
                px(self.terminal_height()),
            ),
        )
    }
    fn activate_header_menu(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.browser_state.selected_pane.as_deref() == Some(id) {
            self.perform_header_intent(window, cx);
            return;
        }
        let Some(session) = self.browser_state.selected_session.clone() else {
            return;
        };
        let old_request = self.browser_request;
        let intent = self.header_controls.intent;
        self.select(Selection::Pane(id.to_owned()), window, cx);
        if self.browser_request != old_request {
            self.header_controls.intent = intent;
            self.header_controls.pending = Some((self.browser_request, session, id.to_owned()));
        }
    }
    pub(super) fn finish_header_actions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((request, session, id)) = self.header_controls.pending.clone() else {
            return;
        };
        if self.browser_request != request
            || !self.presence.active()
            || self.browser_commands.is_none()
            || self.picker.is_some()
            || self.pane_actions.is_some()
            || self.new_session.is_some()
        {
            self.header_controls = Default::default();
            return;
        }
        if self.browser_state.request != request {
            return;
        }
        if self.browser_state.selected_session.as_ref() != Some(&session)
            || self.browser_state.selected_pane.as_ref() != Some(&id)
            || !self.browser_state.panes.iter().any(|p| p.id == id)
        {
            self.header_controls = Default::default();
            return;
        }
        if self.presence.ready()
            && super::pane_actions::Target::capture(&self.browser_state).is_some()
        {
            self.header_controls.pending = None;
            self.perform_header_intent(window, cx);
        }
    }
    fn header_mode(
        &self,
        header: &Header,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !has_mode(header, width)
            || self.browser_state.selected_pane.as_deref() != Some(&header.id)
        {
            return None;
        }
        let history = self.browser_state.history_offset;
        let target = super::pane_actions::Target::capture(&self.browser_state);
        let restore = self
            .browser_state
            .pane_actions
            .as_ref()
            .is_some_and(|a| a.zoomed);
        if history == 0 && (!restore || target.is_none() || action_width(header, width) > 0.) {
            return None;
        }
        let frame = self.browser_state.frame.clone()?;
        let regions = self.browser_state.regions.clone();
        let request = self.browser_request;
        let id = header.id.clone();
        let theme = self.theme();
        let palette = super::design::palette(&theme);
        let ink = header_ink(&theme);
        let rect = self.header_rect(header, width);
        let (label, hint) = if history > 0 {
            ("Back to live", "Return to the live terminal")
        } else {
            ("Restore", "Restore pane layout")
        };
        let hover = palette.element_hover;
        Some(
            div()
                .id(SharedString::from(format!("pane-mode:{id}")))
                .role(Role::Button)
                .aria_label(hint)
                .tooltip(move |_, cx| {
                    let keys = (history == 0).then(|| super::kbd::ZOOM.into());
                    super::glass_ink::tooltip(hint, keys, cx)
                })
                .debug_selector({
                    let id = id.clone();
                    move || format!("pane-mode:{id}")
                })
                .absolute()
                .left(px(f32::from(rect.right())
                    - MODE_WIDTH
                    - action_width(header, width)))
                .top(rect.origin.y)
                .w(px(MODE_WIDTH))
                .h(rect.size.height)
                .overflow_hidden()
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .occlude()
                // Bezel's small ghost button, without its side padding so the
                // label fits the width the header reserves for it.
                .child({
                    use bezel_theme::{Sizing as _, Typeset as _};
                    use bezel_ui::widgets::Buttons as _;
                    palette
                        .button(label, bezel_ui::widgets::ButtonStyle::Ghost, None)
                        .control_size(bezel_theme::ControlSize::Small)
                        .text_style(bezel_theme::TextStyle::Caption)
                        .w_full()
                        .min_h_0()
                        .h(px(bezel_theme::ControlSize::Small.height()).min(rect.size.height))
                        .px_0()
                        .justify_center()
                        .text_color(ink.muted)
                        .hover(move |s| s.bg(hover))
                        .children(super::design::ink_probe({
                            let id = id.clone();
                            move || format!("pane-mode:{id}")
                        }))
                })
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |view, _, window, cx| {
                    cx.stop_propagation();
                    if !current_header(view, request, &frame, &regions, &id)
                        || view.browser_state.selected_pane.as_ref() != Some(&id)
                    {
                        return;
                    }
                    if history > 0 && view.browser_state.history_offset == history {
                        view.return_to_live(window, cx);
                    } else if history == 0
                        && let Some(target) = &target
                    {
                        view.dispatch_captured_pane_action(
                            target,
                            super::pane_actions::Action::Zoom {
                                desired: super::pane_actions::Zoom::Unzoomed,
                            },
                            window,
                            cx,
                        );
                    }
                }))
                .into_any_element(),
        )
    }
    pub(super) fn lower_pane_header_controls(
        &self,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        if self.selection.is_some()
            || self.picker.is_some()
            || self.pane_actions.is_some()
            || self.new_session.is_some()
            || self.divider.is_some()
            || self.resize_gesture.busy()
        {
            return Vec::new();
        }
        self.presentation_headers()
            .iter()
            .filter(|h| h.row.is_some())
            .flat_map(|h| {
                std::iter::once(self.header_mode(h, width, cx))
                    .chain(BUTTONS.map(|intent| self.header_button(h, width, intent, cx)))
                    .flatten()
            })
            .collect()
    }
    pub(super) fn pane_header_row(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.prepare_terminal_font();
        let width =
            self.painter
                .borrow_mut()
                .cell_width(&self.terminal_font.config.font(), window, cx);
        let theme = self.theme();
        let mut row = div()
            .id("pane-header-row")
            .debug_selector(|| "pane-header-row".into())
            .relative()
            .w_full()
            .h(px(self.terminal_height()))
            .flex_shrink_0()
            .overflow_hidden()
            .bg(super::design::palette(&theme).terminal_bg);
        if !hit_regions::is_painted(self.frame.as_ref(), self.browser_state.frame.as_ref())
            || self.selection.is_some()
        {
            return row.into_any_element();
        }
        for header in self
            .presentation_headers()
            .into_iter()
            .filter(|h| h.row.is_none())
        {
            let request = self.browser_request;
            let Some(frame) = self.browser_state.frame.clone() else {
                continue;
            };
            let regions = self.browser_state.regions.clone();
            let id = header.id.clone();
            let mode = (!self.resize_gesture.busy())
                .then(|| self.header_mode(&header, width, cx))
                .flatten();
            row = row
                .child(
                    self.pane_header_label(&header, width, self.browser_header(&header.id, cx))
                        .id(SharedString::from(format!("pane-header:{}", header.id)))
                        .cursor_pointer()
                        .on_click(cx.listener(move |view, _, window, cx| {
                            if current_header(view, request, &frame, &regions, &id) {
                                if view.browser_state.selected_pane.as_ref() != Some(&id)
                                    || view.browser_state.input_target_rejected
                                {
                                    view.select(Selection::Pane(id.clone()), window, cx);
                                } else {
                                    // Focus alone never restores interrupted input authority.
                                    view.terminal_focus.focus(window, cx);
                                }
                            }
                        }))
                        .on_mouse_down(MouseButton::Right, self.header_menu_listener(&header, cx))
                        .map(|title| self.pane_title_a11y(title, &header)),
                )
                .children(mode)
                .children(
                    BUTTONS
                        .into_iter()
                        .filter_map(|intent| self.header_button(&header, width, intent, cx)),
                );
        }
        row.into_any_element()
    }
    fn pane_header_label(&self, header: &Header, width: f32, browser: Option<AnyElement>) -> Div {
        let agent = self
            .browser_state
            .drawn_workspace_agents()
            .and_then(|workspace| {
                if self.browser_state.selected_session.as_ref() != Some(&workspace.session_id) {
                    return None;
                }
                let mut rows = workspace.roster.rows.iter().filter(|row| {
                    row.session_id == workspace.session_id
                        && row.pane_id.as_deref() == Some(&header.id)
                });
                let row = rows.next()?;
                if rows.next().is_some() {
                    return None;
                }
                Some((
                    row,
                    !row.available
                        || !matches!(
                            workspace.roster.phase,
                            super::browser::home_agents::Phase::Live
                                | super::browser::home_agents::Phase::Partial
                        ),
                ))
            });
        let indicator = agent
            .filter(|_| header.width >= 20)
            .and_then(|(row, unavailable)| {
                self.agent_state(
                    row,
                    unavailable,
                    super::agent_indicator::Plate::Header,
                    self.agent_last_known(row),
                )
            });
        // The same kind icon as the pane's sidebar row (#746).
        let icon = pane_kind(
            agent
                .filter(|(_, unavailable)| !unavailable)
                .and_then(|(row, _)| row.harness.as_deref()),
            self.browser_state.panes.iter().find(|p| p.id == header.id),
        )
        .icon();
        let icon = self.panel_icon(&header.id).unwrap_or(icon);
        let browser_icon = self
            .browser_state
            .panes
            .iter()
            .find(|pane| pane.id == header.id)
            .and_then(|pane| pane.browser_icon.as_deref());
        // #718: a plain terminal browser has no controls; say so after the
        // title. Controls that did arrive win over a stale kind.
        let plain = browser.is_none()
            && self.browser_state.plain_browsers.contains(&header.id)
            && !self.browser_state.browser_controls.contains_key(&header.id);
        let selected = self.browser_state.selected_pane.as_deref() == Some(&header.id);
        let theme = self.theme();
        let ink = header_ink(&theme);
        // #746 v3: the focused title in the text ink, the others in the
        // label tier; the kind icon a step quieter on an unfocused card.
        // While the connection's words show, every title and icon steps
        // down to the muted ink (#357).
        let muted = self.connection_mutes_titles();
        let tint = if muted {
            ink.muted
        } else if selected {
            ink.text
        } else {
            ink.label
        };
        let icon_tint = if selected && !muted {
            ink.text
        } else {
            ink.muted
        };
        let size = (self.terminal_height() - 2.).min(bezel_theme::TextStyle::Body.size());
        // Herdr sidebar/row.rs label budgeting and selection styling, rendered
        // with native elements. Never insert title glyphs into terminal cells.
        div()
            .absolute()
            .left(self.header_rect(header, width).origin.x)
            .top(self.header_rect(header, width).origin.y)
            .w(self.header_rect(header, width).size.width)
            .h(self.header_rect(header, width).size.height)
            .min_w_0()
            .overflow_hidden()
            .px(px(if self.card_layout(width).is_some() {
                super::pane_cards::PAD
            } else {
                lattice::TIGHT
            }))
            .pr(px(action_width(header, width)
                + if self.header_mode_visible(header, width) {
                    MODE_WIDTH + lattice::NUDGE
                } else {
                    lattice::NUDGE
                }))
            .when(self.card_layout(width).is_none(), |label| {
                label.bg(super::design::palette(&theme).terminal_bg)
            })
            .text_color(tint)
            .text_size(px(size))
            .font_weight(title_weight(selected))
            .flex()
            .items_center()
            .gap(px(lattice::GAP))
            .child(browser_icon::element(
                browser_icon,
                icon,
                (self.terminal_height() - 2.).clamp(8., 14.),
                icon_tint,
            ))
            .child(browser.unwrap_or_else(|| {
                // The title sits flat in the header row for every pane. Focus
                // shows in its ink and weight, never in a raised chip.
                div()
                    .debug_selector({
                        let id = header.id.clone();
                        move || format!("pane-title:{id}")
                    })
                    .min_w_0()
                    .flex_shrink(1.)
                    .truncate()
                    .text_size(px(size))
                    .text_color(tint)
                    .children(super::design::ink_probe({
                        let id = header.id.clone();
                        move || format!("pane-title:{id}")
                    }))
                    .child(label(&self.browser_state, &header.id))
                    .into_any_element()
            }))
            .when(plain, |row| {
                row.child(
                    div()
                        .debug_selector({
                            let id = header.id.clone();
                            move || format!("pane-plain-browser:{id}")
                        })
                        .min_w_0()
                        .flex_shrink(2.)
                        .truncate()
                        .font_weight(FontWeight::NORMAL)
                        .text_color(ink.muted)
                        .child(PLAIN_BROWSER),
                )
            })
            // The agent's spinner or pill follows the title (#746 v3).
            .children(indicator)
    }
    pub(super) fn pane_header_labels(&self, width: f32, cx: &mut Context<Self>) -> Vec<AnyElement> {
        if self.card_layout(width).is_none() {
            return self
                .lower_pane_headers(width)
                .into_iter()
                .zip(
                    self.presentation_headers()
                        .iter()
                        .filter(|h| h.row.is_some()),
                )
                .map(|(label, header)| {
                    let title = label
                        .id(SharedString::from(format!(
                            "pane-lower-header:{}",
                            header.id
                        )))
                        .on_mouse_down(MouseButton::Right, self.header_menu_listener(header, cx));
                    self.pane_title_a11y(title, header).into_any_element()
                })
                .collect();
        }
        if !hit_regions::is_painted(self.frame.as_ref(), self.browser_state.frame.as_ref()) {
            return Vec::new();
        }
        self.presentation_headers()
            .iter()
            .map(|h| {
                let id = h.id.clone();
                let frame = self.browser_state.frame.clone();
                let regions = self.browser_state.regions.clone();
                let request = self.browser_request;
                let content = (self.remote_copy_header(&h.id, cx))
                    .or_else(|| self.port_forward_header(&h.id, cx))
                    .or_else(|| self.browser_header(&h.id, cx));
                self.pane_header_label(h, width, content)
                    .id(SharedString::from(format!("pane-card-header:{id}")))
                    .debug_selector({
                        let id = id.clone();
                        move || format!("pane-card-header:{id}")
                    })
                    .occlude()
                    .cursor_pointer()
                    .on_mouse_down(MouseButton::Left, {
                        let id = id.clone();
                        cx.listener(move |view, event, _, cx| {
                            cx.stop_propagation();
                            view.pane_move_press(&id, event, cx);
                        })
                    })
                    .on_mouse_down(MouseButton::Right, self.header_menu_listener(h, cx))
                    .map(|title| self.pane_title_a11y(title, h))
                    .aria_description(format!("{}. {}", TITLE_HINT, super::pane_move::HINT))
                    .on_click(cx.listener(move |view, _, window, cx| {
                        cx.stop_propagation();
                        if frame.as_ref().is_some_and(|frame| {
                            current_header(view, request, frame, &regions, &id)
                        }) {
                            if view.browser_state.selected_pane.as_ref() != Some(&id)
                                || view.browser_state.input_target_rejected
                            {
                                view.select(Selection::Pane(id.clone()), window, cx);
                            } else {
                                view.terminal_focus.focus(window, cx);
                            }
                        }
                    }))
                    .into_any_element()
            })
            .collect()
    }
    pub(super) fn lower_pane_headers(&self, width: f32) -> Vec<Div> {
        if self.selection.is_some()
            || !hit_regions::is_painted(self.frame.as_ref(), self.browser_state.frame.as_ref())
        {
            return Vec::new();
        }
        // Labels remain pass-through. Only the separately rendered trailing controls
        // occlude their reserved rectangles; the remaining separator still drags.
        self.presentation_headers()
            .iter()
            .filter(|h| h.row.is_some())
            .map(|h| self.pane_header_label(h, width, None))
            .collect()
    }
    fn presentation_headers(&self) -> Vec<Header> {
        let mut result = if self
            .card_layout(self.input_cell_width.unwrap_or(8.))
            .is_some()
        {
            self.browser_state
                .regions
                .iter()
                .map(|r| Header {
                    id: r.id.clone(),
                    left: r.left,
                    width: r.width,
                    row: Some(r.top),
                })
                .collect()
        } else {
            headers(&self.browser_state)
        };
        if let Some(preview) = self.divider_content_preview() {
            for header in &mut result {
                if let Some(region) = preview.regions.iter().find(|r| r.id == header.id) {
                    header.left = region.left;
                    header.width = region.width;
                    header.row = region.top.checked_sub(1);
                }
            }
        }
        result
    }
}
/// A plain terminal browser's header line (#718).
pub(super) const PLAIN_BROWSER: &str = "This browser has no Tmux IDE controls";
