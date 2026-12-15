// objc 0.2's selectors expand a legacy cargo-clippy cfg in the native test adapter.
#![cfg_attr(feature = "integration-test", allow(unexpected_cfgs))]

mod actions;
mod app;
mod chat_kit;
mod config;
mod contrast;
mod controls;
mod error;
mod fonts;
#[cfg(test)]
mod gpui_cached_isolated_tests;
#[cfg(test)]
mod gpui_fresh_tests;
#[cfg(test)]
mod gpui_isolated_reuse_tests;
mod icons;
mod input;
mod notifications;
mod plural;
mod search_input;
mod sidebar;
mod terminal;
mod terminal_painter;
mod titlebar;
mod tmux_cli;
#[cfg(target_os = "macos")]
pub mod tmux_native_surface;
mod tmux_snapshot;
mod web_url;
mod window;

#[cfg(feature = "integration-test")]
mod performance;

pub use error::{Error, Result};

pub(crate) use actions::{Quit, RunCommand};

#[cfg(feature = "visual-capture")]
#[doc(hidden)]
pub use chat_kit::gallery::capture_chat_gallery;
#[cfg(feature = "chat-playground")]
#[doc(hidden)]
pub use chat_kit::playground::run_chat_playground;
#[cfg(feature = "visual-capture")]
#[doc(hidden)]
pub use tmux_snapshot::visual_capture::capture_catalog_themes;
#[cfg(feature = "visual-capture")]
#[doc(hidden)]
pub use tmux_snapshot::visual_capture::parity::glyph_parity;
#[cfg(feature = "visual-capture")]
#[doc(hidden)]
pub use tmux_snapshot::visual_capture::perf::{AllocCounter, SCENARIOS, perf_bench};
#[cfg(feature = "visual-capture")]
#[doc(hidden)]
pub use tmux_snapshot::visual_capture::picker::capture_new_pane_gallery;

pub fn run_tmux() -> std::process::ExitCode {
    // A dev try-out of chat panes against a daemon built from source (#895).
    if herdr_client::tmux_daemon::enable_chat_preview_from(|name| std::env::var(name).ok()) {
        eprintln!(
            "tmux-ide: chat preview on: a 2.9.29 daemon built from source is asked for the chat lane"
        );
    }
    // A dev try-out or benchmark of many-pane states (#975).
    if herdr_client::tmux_daemon::enable_many_pane_preview_from(|name| std::env::var(name).ok()) {
        eprintln!("tmux-ide: many-pane preview on: 126 is offered to a daemon that advertises it");
    }
    tmux_cli::run(std::env::args_os().skip(1).collect())
}

/// Opt-in isolated protocol qualification; does not open a desktop window.
#[cfg(feature = "integration-test")]
pub fn run_tmux_journey_probe() -> anyhow::Result<()> {
    tmux_snapshot::journey_probe::run()
}

/// Opt-in live check of remote copy on the real pasteboard; no window.
#[cfg(feature = "integration-test")]
pub fn run_remote_copy_probe() -> anyhow::Result<()> {
    tmux_snapshot::remote_copy_probe::run()
}
