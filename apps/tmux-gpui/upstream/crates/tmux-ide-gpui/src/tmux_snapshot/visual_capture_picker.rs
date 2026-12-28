//! The new-pane picker (#922) at narrow pane widths (#929), as PNGs: the
//! list, typed text and the "Which agent?" step at 320, 400, 500 and 800
//! px, in the light and dark catalog themes. Dev-only, behind the
//! `visual-capture` feature; run through `examples/new_pane_gallery.rs`.
use super::catalog_appearance;
use crate::tmux_snapshot::{
    browser,
    new_pane::{Picker, Seed},
};
use anyhow::{Context as _, Result};
use gpui::*;
use std::{path::Path, sync::Arc};

/// A catalog theme's palette, for the chat's gallery.
pub(crate) fn catalog_palette(id: &str) -> Result<bezel_theme::Theme> {
    let theme = catalog_appearance(id)?.native();
    Ok(crate::tmux_snapshot::design::palette(&theme))
}

const WIDTHS: [f32; 4] = [320., 400., 500., 800.];
const HEIGHT: f32 = 620.;

struct Pane {
    picker: Entity<Picker>,
}
impl Render for Pane {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.picker.clone())
    }
}

fn state(shown: &str) -> browser::State {
    let mut state = browser::State {
        surface: browser::Surface::Workspace,
        chat_workspace: Some("tmux-ide".into()),
        selected_session: Some("s".into()),
        sessions: vec![browser::Choice {
            id: "s".into(),
            label: "tmux-ide".into(),
            pane_count: None,
            window_id: None,
            browser_icon: None,
            display_name_source: None,
            window_label: None,
            largest_window: None,
        }],
        ..Default::default()
    };
    state.remote_copy.machine = "Local".into();
    state.new_panes.insert(
        "pane-b".into(),
        Seed {
            text: if shown == "typed" {
                "pnpm dev".into()
            } else {
                String::new()
            },
            agent: shown == "agent",
            place: "Right of Session feedback confirmation".into(),
        },
    );
    state
}

/// Saves `<dir>/<theme>-<state>-<width>.png` for each width and state.
#[doc(hidden)]
pub fn capture_new_pane_gallery(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let mut cx = VisualTestAppContext::with_asset_source(
        gpui_platform::current_platform(false),
        Arc::new(crate::icons::Icons),
    );
    cx.update(|cx| cx.set_reduce_motion(true));
    for theme_id in ["light", "dark"] {
        let theme = catalog_appearance(theme_id)?.native();
        for shown in ["list", "typed", "agent"] {
            for width in WIDTHS {
                let path = dir.join(format!("{theme_id}-{shown}-{width}.png"));
                let bounds = Bounds {
                    origin: point(px(-10000.), px(-10000.)),
                    size: size(px(width), px(HEIGHT)),
                };
                let theme = theme.clone();
                let handle = cx.update(|cx| {
                    cx.open_window(
                        WindowOptions {
                            window_bounds: Some(WindowBounds::Windowed(bounds)),
                            focus: false,
                            show: false,
                            ..Default::default()
                        },
                        |_, cx| {
                            let picker = cx.new(|_| {
                                let mut picker =
                                    Picker::new("pane-b".into(), WeakEntity::new_invalid());
                                picker.sync(&state(shown), &theme);
                                picker
                            });
                            cx.new(|_| Pane { picker })
                        },
                    )
                })?;
                for _ in 0..3 {
                    cx.run_until_parked();
                    cx.update_window(handle.into(), |_, window, _| window.refresh())?;
                }
                let image = cx.capture_screenshot(handle.into())?;
                image
                    .save_with_format(&path, image::ImageFormat::Png)
                    .with_context(|| format!("save {}", path.display()))?;
                cx.update_window(handle.into(), |_, window, _| window.remove_window())?;
                cx.run_until_parked();
                eprintln!("captured {}", path.display());
            }
        }
    }
    Ok(())
}
