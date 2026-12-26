//! The pickers a capture opens (`visual_capture_dialogs.rs`).
use super::*;

const ID: &str = "00000000-0000-4000-8000-000000000001";

impl SnapshotView {
    pub(in crate::tmux_snapshot) fn open_picker_for_capture(
        &mut self,
        name: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if name == "themes" {
            self.open_picker_mode(Mode::Theme, window, cx);
            return;
        }
        if !name.starts_with("machine") || name == "machine" {
            return;
        }
        self.browser_state.machines = serde_json::from_value(serde_json::json!({
            "revision": 1, "available": true, "pending": false, "error": null, "message": null,
            "machines": [
                {"id": ID, "label": "Build host", "sshTarget": "demo@build-host", "enabled": true}
            ]
        }))
        .ok();
        self.open_machine_management(window, cx);
        match name {
            "machine-edit" => self.begin_machine_edit(ID, 1, window, cx),
            "machine-remove" => self.begin_machine_removal(ID, 1, window, cx),
            _ => {}
        }
    }
}
