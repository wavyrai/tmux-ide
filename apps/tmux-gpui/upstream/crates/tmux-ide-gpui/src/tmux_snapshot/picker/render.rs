//! Shared native picker overlay chrome.
use super::*;
use crate::typography::{self, Typeset as _};
impl SnapshotView {
    /// Herdr menu chrome supplies occlusion, themed borders and shadow; like the
    /// TUI palette this floats above the unchanged workspace near its top sixth.
    pub(in crate::tmux_snapshot) fn picker_popover(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        self.picker.as_ref().filter(|p| {
            matches!(
                p.mode,
                Mode::Commands
                    | Mode::Navigation
                    | Mode::Attention
                    | Mode::Reference
                    | Mode::Help
                    | Mode::WhatsNew
                    | Mode::Font
                    | Mode::Theme
                    | Mode::Plugins
                    | Mode::ForwardPort
            )
        })?;
        let theme = self.theme();
        super::super::design::prepare(&theme, self.chrome.allowed(), cx);
        let ink = super::super::design::popover_ink(&theme);
        let viewport = window.viewport_size();
        let pane_scope = self.picker.as_ref().is_some_and(|p| p.pane_scope.is_some());
        // Pane rows are single-line. Budget heading/search/padding separately,
        // then cap the list so filtering removes empty space without growing past the viewport.
        let content_height = self
            .picker
            .as_ref()
            .filter(|_| pane_scope)
            .map_or(400., |p| {
                let line = typography::LABEL.line();
                let feedback = if p.error.is_some() { line + 12. } else { 0. };
                (112. + feedback + p.rows.len() as f32 * (line + 12.)).min(340.)
            });
        Some(
            div()
                .id("commands-overlay")
                .debug_selector(|| "commands-overlay".into())
                .absolute()
                .inset_0()
                .size_full()
                .flex()
                .justify_center()
                .pt((viewport.height / 6.).min(px(80.)))
                // `popover::modal_glass`'s lighter scrim: the palette is a
                // glass popover, and the standard dim buries its backdrop.
                .bg(bezel_theme::scrim(0.35))
                .occlude()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|view, _, window, cx| {
                        view.close_picker(window, cx);
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
                .on_scroll_wheel(|_, _, cx| cx.stop_propagation())
                .child(
                    // The card enters as Bezel's menus do, over MENU_IN (#761);
                    // the scrim is there at once, and closing is instant.
                    bezel_motion::menu_in(
                        "commands-popover-in",
                        // Bezel's popover card, on an opaque plate rather than
                        // glass: it floats over live terminal output (PM, #671
                        // round 2). Glass stays on the sidebar and titlebar.
                        bezel_ui::popover::popover_card(&super::super::design::palette(&theme))
                            .typeset(typography::LABEL)
                            .bg(ink.plate)
                            .border_1()
                            .border_color(super::super::design::palette(&theme).border)
                            .shadow(bezel_theme::surface_shadows())
                            .text_color(ink.text)
                            .id("commands-popover")
                            .debug_selector(|| "commands-popover".into())
                            .w((viewport.width - px(24.))
                                .max(px(0.))
                                .min(px(if pane_scope { 360. } else { 560. })))
                            .map(|card| {
                                let room = (viewport.height
                                    - (viewport.height / 6.).min(px(80.))
                                    - px(48.))
                                .max(px(0.));
                                // A form is as tall as it is; a list keeps its height.
                                if self.picker.as_ref().is_some_and(|p| p.agent.is_some()) {
                                    card.self_start().max_h(room)
                                } else {
                                    card.h(room.min(px(content_height)))
                                }
                            })
                            .occlude()
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
                            .on_click(|_, _, cx| cx.stop_propagation())
                            .child(self.picker_render(cx)),
                    ),
                )
                .into_any_element(),
        )
    }
    pub(in crate::tmux_snapshot) fn picker_render(&self, cx: &mut Context<Self>) -> AnyElement {
        if self.picker.as_ref().is_some_and(|p| p.agent.is_some()) {
            return self.new_agent_render(cx);
        }
        let Some(picker) = &self.picker else {
            return div().into_any_element();
        };
        let theme = self.theme();
        // Once per draw: every row, heading and hint below reads these.
        let bezel = super::super::design::palette(&theme);
        let ink = super::super::design::popover_ink(&theme);
        let mut panel = div()
            .id("tmux-picker")
            .size_full()
            .flex()
            .flex_col()
            .gap(px(crate::lattice::TIGHT))
            .when(picker.mode == Mode::Commands, |panel| {
                panel
                    .children(self.developer_mode.note.map(|note| {
                        div()
                            .id("developer-mode-note")
                            .px(px(crate::lattice::GAP))
                            .py(px(crate::lattice::TIGHT))
                            .child(note)
                    }))
                    .children(self.cursor_motion.note.map(|note| {
                        div()
                            .id("cursor-motion-note")
                            .px(px(crate::lattice::GAP))
                            .py(px(crate::lattice::TIGHT))
                            .child(note)
                    }))
            })
            .when(picker.mode == Mode::Theme, |panel| {
                panel.child(theme_style::heading(self))
            })
            .when(picker.mode == Mode::Font, |panel| {
                panel
                    .child(
                        div()
                            .px(px(crate::lattice::GAP))
                            .py(px(crate::lattice::TIGHT))
                            .child(format!(
                                "Terminal font · {} · size {}",
                                self.terminal_font.config.family, self.terminal_font.config.size
                            )),
                    )
                    .child(
                        div()
                            .px(px(crate::lattice::GAP))
                            .text_color(ink.muted)
                            .child(
                                self.terminal_font
                                    .note
                                    .unwrap_or("Automatic installed symbol fallbacks"),
                            ),
                    )
            })
            .when(picker.mode.is_reference(), |panel| {
                panel.child(
                    div()
                        .px(px(crate::lattice::GAP))
                        .py(px(crate::lattice::TIGHT))
                        .child(reference::heading(picker.mode)),
                )
            })
            .when(picker.mode == Mode::Commands, |panel| {
                panel.child(section_heading(
                    &bezel,
                    ink,
                    if picker.pane_scope.is_some() {
                        "Pane actions"
                    } else {
                        "Commands"
                    },
                    picker.pane_scope.is_none().then_some("F5"),
                ))
            })
            .when(
                picker.mode == Mode::Commands
                    && picker.pane_scope.is_none()
                    && self.browser_state.fleet.is_some(),
                |panel| {
                    panel.child(
                        div()
                            .px(px(crate::lattice::GAP))
                            .py(px(crate::lattice::TIGHT))
                            .child(self.palette_status()),
                    )
                },
            )
            .when(picker.mode == Mode::Navigation, |panel| {
                panel.child(section_heading(
                    &bezel,
                    ink,
                    "Sessions and panes",
                    Some("F6"),
                ))
            })
            .when(picker.mode == Mode::Attention, |panel| {
                panel
                    .child(section_heading(&bezel, ink, "Needs attention", Some("F7")))
                    .child(self.attention_heading())
            })
            .child(picker.search.clone());
        if picker.mode == Mode::Theme
            && let Some(a) = &self.browser_state.appearance
            && let Some(error) = &a.error
        {
            panel = panel.child(
                div()
                    .id("theme-picker-error")
                    .px(px(crate::lattice::GAP))
                    .child(error.clone()),
            );
        }
        if let Some(note) = picker.note {
            panel = panel.child(
                div()
                    .id("command-picker-note")
                    .px(px(crate::lattice::GAP))
                    .child(note),
            );
        }
        if let Some(error) = picker.error {
            panel = panel.child(
                div()
                    .id("theme-command-error")
                    .px(px(crate::lattice::GAP))
                    .child(error),
            );
        }
        let mut list = div()
            .id("picker-results")
            .debug_selector(|| "picker-results".into())
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&picker.scroll);
        for (index, row) in picker.rows.iter().enumerate() {
            let target = row.target.clone();
            let enabled = !picker.mode.is_reference()
                && (self.browser_commands.is_some()
                    || matches!(&target, Target::Command(Action::CopyDiagnostics)))
                && match &target {
                    Target::Font(choice) => self.terminal_font.can_choose(choice),
                    Target::Command(Action::DeveloperMode(_)) => {
                        self.developer_mode.ready && !self.developer_mode.saving
                    }
                    Target::Command(Action::CursorMotion(_)) => {
                        self.cursor_motion.ready && !self.cursor_motion.saving
                    }
                    _ => true,
                }
                && current(&self.browser_state, &target);
            if picker.mode == Mode::Theme {
                list = list.child(theme_style::row(self, index, row, enabled, ink, cx));
                continue;
            }
            let hint = match &target {
                Target::Command(Action::Home) => Some("F1"),
                Target::Command(Action::Terminals) => Some("F2"),
                Target::Command(Action::Sessions) => Some("F6"),
                Target::Command(Action::ToggleSidebar) => Some("F10"),
                Target::PaneAction {
                    action: pane_commands::Action::Focus(direction),
                    ..
                } => Some(super::super::kbd::FOCUS[*direction].1),
                Target::PaneAction {
                    action: pane_commands::Action::Zoom(_),
                    ..
                } => Some(super::super::kbd::ZOOM),
                Target::PaneAction {
                    action: pane_commands::Action::SplitRight,
                    ..
                } => Some("⌘D"),
                Target::PaneAction {
                    action: pane_commands::Action::SplitDown,
                    ..
                } => Some("⌘⇧D"),
                Target::PaneAction {
                    action: pane_commands::Action::NewWindow,
                    ..
                } => Some("⌘T"),
                Target::PaneAction {
                    action: pane_commands::Action::Close,
                    ..
                } => Some("⌘W"),
                _ => None,
            };
            let label = if hint.is_some() {
                row.label
                    .rsplit_once(" · F")
                    .map_or(row.label.as_str(), |(label, _)| label)
            } else {
                &row.label
            };
            // An attention agent whose state may be old says so (#362), as of
            // this draw.
            let marked;
            let label = match &target {
                Target::Attention { key, .. } if self.attention_last_known(key) => {
                    marked = format!("{label} · {}", super::super::agent_indicator::LAST_KNOWN);
                    marked.as_str()
                }
                _ => label,
            };
            list = list.child(
                super::super::design::menu_row(&bezel, index == picker.selected, self.outlines())
                    .id(("picker-row", index))
        .role(if enabled && !picker.mode.is_reference() { Role::Button } else { Role::Label })
                    .when(!enabled && !picker.mode.is_reference() && picker.mode != Mode::Plugins, |row| row.aria_description("Unavailable"))
        .aria_label(if label == row.label { row.label.clone() } else { label.to_owned() })
                    .debug_selector(move || format!("picker-row-{index}"))
                    .when(!picker.mode.is_reference(), |row| row.truncate())
                    .when(picker.mode.is_reference(), |row| {
                        row.w_full().whitespace_normal()
                    })
                    .when(enabled, |row| row.cursor_pointer())
                    .text_color(if enabled || picker.mode.is_reference() {
                        ink.text
                    } else {
                        ink.muted
                    })
                    .when(picker.mode == Mode::Font, |row| {
                        row.min_h(px(super::super::controls::CONTROL_HEIGHT))
                            .flex().items_center().gap(px(crate::lattice::GAP))
                            .child(div().size(px(16.)).flex_shrink_0().when(
                                matches!(&target, Target::Font(super::super::terminal_font::Choice::Family(name)) if *name == self.terminal_font.config.family),
                                |slot| slot.child(svg().path("icons/check.svg").size_full().text_color(rgb(theme.foreground))),
                            ))
                    })
                    .child(div().flex_1().min_w_0().when(!picker.mode.is_reference(), |label| label.truncate()).child(label.to_owned()))
                    .children(super::super::design::ink_probe(move || format!("palette-row-{index}")))
                    .children(super::super::design::text_probe(move || format!("palette-row-{index}"), label))
                    .children(hint.map(|hint| keycap(&bezel, ink, hint)))
                    .when(enabled, |row| {
                        row.on_click(cx.listener(move |view, _, window, cx| {
                            view.choose_picker(target.clone(), window, cx)
                        }))
                    }),
            );
        }
        panel = panel.child(list).when(picker.mode == Mode::Theme, |panel| {
            panel.child(
                div()
                    .debug_selector(|| "picker-key-hints".into())
                    .px(px(crate::lattice::GAP))
                    .pt(px(crate::lattice::GAP))
                    .pb(px(crate::lattice::TIGHT))
                    .flex()
                    .gap(px(crate::lattice::INSET))
                    .children(
                        [("↑↓", "Browse"), ("↩", "Apply"), ("Esc", "Close")]
                            .map(|(cap, label)| key_hint(&bezel, ink, cap, label)),
                    ),
            )
        });
        panel.into_any_element()
    }
}

/// A palette section heading, with the mode's key as a keycap rather than
/// glued into the text.
fn section_heading(
    bezel: &bezel_theme::Theme,
    ink: super::super::design::PopoverInk,
    label: &'static str,
    key: Option<&'static str>,
) -> Div {
    div()
        .px(px(crate::lattice::GAP))
        .py(px(crate::lattice::TIGHT))
        .typeset(typography::LABEL.medium())
        .text_color(ink.muted)
        .child(label)
        .children(super::super::design::ink_probe(move || {
            format!("palette-heading-{label}")
        }))
        .flex()
        .items_center()
        .justify_between()
        .children(key.map(|key| keycap(bezel, ink, key)))
}

/// Bezel's keycap, inked on the palette plate.
fn keycap(
    bezel: &bezel_theme::Theme,
    ink: super::super::design::PopoverInk,
    key: &'static str,
) -> Div {
    super::super::kbd::badge(bezel, key)
        .text_color(ink.muted)
        .children(super::super::design::ink_probe(move || {
            format!("palette-keycap-{key}")
        }))
}

/// Bezel's `key_hint_text` (a keycap and its label), with both inked on the
/// palette plate; Bezel paints the label at 45% of muted.
fn key_hint(
    bezel: &bezel_theme::Theme,
    ink: super::super::design::PopoverInk,
    cap: &'static str,
    label: &'static str,
) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(crate::lattice::SNUG))
        .child(
            bezel_ui::popover::key_cap(bezel)
                .typeset(typography::BADGE)
                .text_color(ink.muted)
                .child(cap),
        )
        .child(
            div()
                .text_color(ink.muted)
                .child(label)
                .children(super::super::design::ink_probe(move || {
                    format!("palette-legend-{label}")
                })),
        )
}
