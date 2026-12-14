//! Dev-only: the new-pane picker at narrow pane widths (#929) as
//! screenshots, with no display. `cargo run -p tmux-ide-gpui --features
//! visual-capture --example new_pane_gallery -- <dir>`.
use std::path::PathBuf;

fn main() -> anyhow::Result<()> {
    let dir = std::env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("usage: new_pane_gallery <dir>"))?;
    // main() runs on the main thread, which the macOS platform requires.
    tmux_ide_gpui::capture_new_pane_gallery(&dir)
}
