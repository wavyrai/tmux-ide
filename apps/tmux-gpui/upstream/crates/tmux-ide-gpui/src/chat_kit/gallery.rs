//! Dev-only: the mockup's six states, drawn by the kit offscreen and saved as
//! `<dir>/state-<n>.png`, plus `state-1-narrow.png` with the meta row folded
//! into the compact menu, and `unsaved-*.png` with the line about a history
//! that isn't saved. Built only with the `visual-capture` feature; run
//! through `examples/chat_gallery.rs` on the main thread.
use super::{
    fixtures, mark,
    model::{Agent, Machine, ViewModel},
    pane::ChatPane,
    style,
};
use crate::fonts::StyledFont;
use crate::tmux_snapshot::visual_capture::picker;
use crate::typography::{self, Typeset as _};
use anyhow::Context as _;
use bezel_theme::Theme;
use gpui::{prelude::*, *};
use herdr_client::tmux_daemon::SavingProblem;
use std::{path::Path, sync::Arc};

/// The chat pane's size in the captures: the mockup's pane height, wide
/// enough for the full meta row.
const PANE: (f32, f32) = (700., 784.);
/// The narrow capture, under the 620 px fold.
const NARROW: f32 = 560.;

/// Saves the six states, and the narrow one, under `dir`.
#[doc(hidden)]
pub fn capture_chat_gallery(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let mut cx = VisualTestAppContext::with_asset_source(
        gpui_platform::current_platform(false),
        Arc::new(crate::icons::Icons),
    );
    cx.update(|cx| {
        bezel_theme::set_current_appearance(bezel_theme::Appearance::Dark);
        style::install_theme(cx);
        super::keys::init(cx);
        // A capture is one frame: draw it settled, as Reduce motion does.
        cx.set_reduce_motion(true);
    });
    for n in 1..=6 {
        let path = dir.join(format!("state-{n}.png"));
        capture(&mut cx, gallery_body(n), PANE.0, &path)?;
        eprintln!("captured {} ({})", path.display(), fixtures::STATES[n - 1]);
    }
    let path = dir.join("state-1-narrow.png");
    capture(&mut cx, gallery_body(1), NARROW, &path)?;
    eprintln!("captured {}", path.display());
    for (id, theme) in [("neutral-dark", "dark"), ("neutral", "light")] {
        let look = picker::catalog_palette(id)?;
        cx.update(|cx| {
            bezel_theme::set_current_appearance(look.appearance);
            cx.set_global(look);
        });
        let mut remote = fixtures::unsaved(SavingProblem::DiskFull);
        remote.machine = Machine {
            name: "build-server-amsterdam-03.example".into(),
            local: false,
        };
        for (name, vm, width) in [
            ("disk", fixtures::unsaved(SavingProblem::DiskFull), PANE.0),
            ("disk-narrow", remote, 400.),
            (
                "not-allowed",
                fixtures::unsaved(SavingProblem::NotAllowed),
                PANE.0,
            ),
        ] {
            let path = dir.join(format!("unsaved-{name}-{theme}.png"));
            capture(&mut cx, Shown::Pane(Box::new(vm)), width, &path)?;
            eprintln!("captured {}", path.display());
        }
    }
    Ok(())
}

enum Shown {
    Pane(Box<ViewModel>),
    Marks,
}

fn gallery_body(n: usize) -> Shown {
    match n {
        6 => Shown::Marks,
        n => Shown::Pane(Box::new(fixtures::state(n))),
    }
}

fn capture(cx: &mut VisualTestAppContext, shown: Shown, width: f32, path: &Path) -> Result<()> {
    let height = PANE.1;
    let bounds = Bounds {
        origin: point(px(-10000.), px(-10000.)),
        size: size(px(width + 16.), px(height + 16.)),
    };
    let handle = cx.update(|cx| {
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                focus: false,
                show: false,
                ..Default::default()
            },
            |_, cx| {
                let body = match shown {
                    Shown::Marks => Body::Marks,
                    Shown::Pane(vm) => Body::Pane(cx.new(|cx| ChatPane::new(*vm, cx))),
                };
                cx.new(|_| Gallery { body })
            },
        )
    })?;
    for _ in 0..4 {
        cx.run_until_parked();
        cx.update_window(handle.into(), |_, window, _| window.refresh())?;
    }
    cx.run_until_parked();
    let image = cx.capture_screenshot(handle.into())?;
    image
        .save_with_format(path, image::ImageFormat::Png)
        .with_context(|| format!("save {}", path.display()))?;
    cx.update_window(handle.into(), |_, window, _| window.remove_window())?;
    cx.run_until_parked();
    Ok(())
}

enum Body {
    Pane(Entity<ChatPane>),
    /// State 6: how a chat shows in the sidebar and on Home.
    Marks,
}

struct Gallery {
    body: Body,
}

impl Render for Gallery {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = style::theme(cx);
        let font = crate::config::Config::default().ui;
        let body = match &self.body {
            Body::Pane(pane) => pane.clone().into_any_element(),
            Body::Marks => marks(&theme),
        };
        div()
            .size_full()
            .p(px(crate::lattice::GAP))
            .bg(theme.surface)
            .text_font(&font)
            .typeset(typography::LABEL)
            .text_color(theme.text)
            .child(
                div()
                    .size_full()
                    .rounded(px(10.))
                    .overflow_hidden()
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.terminal_bg)
                    .child(body),
            )
    }
}

/// A spinner and "Working", as a Home chip says it.
fn working(theme: &Theme) -> AnyElement {
    div()
        .flex()
        .items_center()
        .gap(px(crate::lattice::SNUG))
        .typeset(typography::SMALL)
        .text_color(theme.text_muted)
        .child(style::spinner(theme))
        .child("Working")
        .into_any_element()
}

/// Sidebar rows and Home's agent chips: a chat wears its agent's mark with
/// the chat badge, a terminal agent the bare mark (#895 decision 6).
fn marks(theme: &Theme) -> AnyElement {
    let claude = Agent::claude_code();
    let codex = Agent::codex();
    let row = |glyph: AnyElement, label: &str, state: AnyElement, selected: bool| {
        div()
            .h(px(30.))
            .px(px(crate::lattice::GAP))
            .flex()
            .items_center()
            .gap(px(crate::lattice::GAP))
            .rounded(px(7.))
            .when(selected, |r| r.bg(theme.element_active))
            .text_color(theme.text)
            .child(
                div()
                    .size(px(18.))
                    .flex()
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .rounded(px(5.))
                    .border_1()
                    .border_color(theme.border_strong)
                    .child(glyph),
            )
            .child(div().flex_1().truncate().child(label.to_owned()))
            .child(state)
    };
    let quiet = |text: &str| {
        div()
            .typeset(typography::SMALL)
            .text_color(theme.text_muted)
            .child(text.to_owned())
            .into_any_element()
    };
    let done = div()
        .text_color(theme.success)
        .child("✓")
        .into_any_element();
    let chip = |glyph: AnyElement, label: &str, state: AnyElement, attention: bool| {
        div()
            .h(px(24.))
            .px(px(crate::lattice::GAP))
            .flex()
            .items_center()
            .gap(px(crate::lattice::SNUG))
            .rounded_full()
            .typeset(typography::SMALL)
            .map(|c| match attention {
                true => c.bg(theme.warning.opacity(0.16)).text_color(theme.warning),
                false => c.border_1().border_color(theme.border_strong),
            })
            .child(glyph)
            .child(label.to_owned())
            .child(state)
    };
    let heading = |text: &str| {
        div()
            .mt(px(crate::lattice::BLOCK))
            .mb(px(crate::lattice::TIGHT))
            .typeset(typography::SMALL)
            .text_color(theme.text_muted)
            .child(text.to_owned())
    };
    div()
        .size_full()
        .p(px(crate::lattice::MARGIN))
        .flex()
        .flex_col()
        .child(heading("Sidebar"))
        .child(
            div()
                .w(px(260.))
                .flex()
                .flex_col()
                .gap(px(crate::lattice::NUDGE))
                .child(row(
                    mark::chat_mark(&claude, 10., theme).into_any_element(),
                    "Fix flaky reconnect test",
                    style::spinner(theme).into_any_element(),
                    false,
                ))
                .child(row(
                    mark::agent_mark(&claude, 10., theme.text_muted).into_any_element(),
                    "claude",
                    done,
                    false,
                ))
                .child(row(
                    mark::chat_mark(&claude, 10., theme).into_any_element(),
                    "Retry policy for uploads",
                    style::pill("Needs input", theme).into_any_element(),
                    true,
                ))
                .child(row(
                    mark::agent_mark(&codex, 10., theme.text_muted).into_any_element(),
                    "codex",
                    style::spinner(theme).into_any_element(),
                    false,
                ))
                .child(row(
                    mark::chat_mark(&codex, 10., theme).into_any_element(),
                    "New chat",
                    quiet("Not installed"),
                    false,
                )),
        )
        .child(heading("Home"))
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap(px(crate::lattice::SNUG))
                .child(chip(
                    mark::chat_mark(&claude, 11., theme).into_any_element(),
                    "Claude Code",
                    working(theme),
                    false,
                ))
                .child(chip(
                    mark::agent_mark(&claude, 11., theme.text_muted).into_any_element(),
                    "Claude",
                    quiet("· Done"),
                    false,
                ))
                .child(chip(
                    mark::chat_mark(&claude, 11., theme).into_any_element(),
                    "Claude Code · Needs input: Run pnpm build",
                    div().into_any_element(),
                    true,
                ))
                .child(chip(
                    mark::agent_mark(&codex, 12., theme.text_muted).into_any_element(),
                    "Codex",
                    working(theme),
                    false,
                )),
        )
        .child(
            div()
                .mt(px(crate::lattice::MARGIN))
                .flex()
                .gap(px(crate::lattice::BLOCK))
                .typeset(typography::SMALL)
                .text_color(theme.text_muted)
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(crate::lattice::INSET))
                        .child(mark::chat_mark(&claude, 11., theme))
                        .child("Chat pane (native chat)"),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(crate::lattice::SNUG))
                        .child(mark::agent_mark(&claude, 11., theme.text_muted))
                        .child(mark::agent_mark(&codex, 12., theme.text_muted))
                        .child("Agent in a terminal pane"),
                ),
        )
        .into_any_element()
}
