//! "Ask what a new pane should be" (#922): on by default. Saved as its
//! opposite in ~/.config/tmux-ide/gpui-new-pane-skip.json, in Developer
//! mode's format, so a missing file means the picker asks.
use super::super::{SnapshotView, developer_mode, opaque_window::Setting};
use gpui::Context;

const FILE: &str = "gpui-new-pane-skip.json";
const SAVE_FAILED: &str = "Could not save the new-pane setting; previous setting retained";

impl SnapshotView {
    pub(in crate::tmux_snapshot) fn load_new_pane_setting(&mut self, cx: &mut Context<Self>) {
        if self.new_pane.loading || self.new_pane.skip.ready {
            return;
        }
        self.new_pane.loading = true;
        let path = developer_mode::config_path(FILE);
        self.new_pane.skip_path = path.clone();
        let task = cx
            .background_executor()
            .spawn(async { Setting::load(path) });
        cx.spawn(async move |view, cx| {
            let setting = task.await;
            let _ = view.update(cx, |view, cx| {
                view.new_pane.skip = setting;
                view.new_pane.loading = false;
                view.refresh_picker(cx);
            });
        })
        .detach();
    }

    /// Saves first and applies on success, as the other saved settings do.
    pub(in crate::tmux_snapshot) fn set_new_pane_asks(
        &mut self,
        ask: bool,
        cx: &mut Context<Self>,
    ) {
        let setting = &mut self.new_pane.skip;
        if !setting.ready || setting.saving || setting.enabled != ask {
            return;
        }
        let Some(path) = self.new_pane.skip_path.clone() else {
            setting.note = Some(SAVE_FAILED);
            cx.notify();
            return;
        };
        setting.saving = true;
        cx.notify();
        let task = cx
            .background_executor()
            .spawn(async move { developer_mode::write(&path, !ask) });
        cx.spawn(async move |view, cx| {
            let result = task.await;
            let _ = view.update(cx, |view, cx| {
                let setting = &mut view.new_pane.skip;
                setting.saving = false;
                if result.is_ok() {
                    setting.enabled = !ask;
                    setting.note = None;
                } else {
                    setting.note = Some(SAVE_FAILED);
                }
                view.refresh_picker(cx);
            });
        })
        .detach();
    }
}
