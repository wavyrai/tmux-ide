//! Dev-only: the chat pane kit in a real window, with a simulated chat on a
//! timer. `cargo run -p tmux-ide-gpui --release --features chat-playground
//! --example chat_playground`.
fn main() {
    // main() runs on the main thread, which the macOS platform requires.
    tmux_ide_gpui::run_chat_playground();
}
