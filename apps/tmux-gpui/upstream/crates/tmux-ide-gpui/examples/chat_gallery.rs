//! Dev-only: the chat pane kit's six mockup states as screenshots, with no
//! display. `cargo run -p tmux-ide-gpui --features visual-capture --example
//! chat_gallery -- <dir>`.
use std::path::PathBuf;

fn main() -> anyhow::Result<()> {
    let dir = std::env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("usage: chat_gallery <dir>"))?;
    // main() runs on the main thread, which the macOS platform requires.
    tmux_ide_gpui::capture_chat_gallery(&dir)
}
