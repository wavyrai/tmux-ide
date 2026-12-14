//! The chat pane's keys. While a permission waits, Cmd+Return allows it and
//! Cmd+Backspace denies it (#895 decision 2); Return sends, Shift+Return is a
//! new line, Esc stops a running turn.
use gpui::{App, KeyBinding, actions};

/// The pane's key context, around the transcript and the composer.
pub(crate) const CONTEXT: &str = "ChatPane";

actions!(chat_pane, [AllowPermission, DenyPermission, NewLine, Stop]);

/// The pane's bindings, scoped to [`CONTEXT`].
pub(crate) fn bindings() -> Vec<KeyBinding> {
    let ctx = Some(CONTEXT);
    vec![
        KeyBinding::new("cmd-enter", AllowPermission, ctx),
        KeyBinding::new("cmd-backspace", DenyPermission, ctx),
        KeyBinding::new("shift-enter", NewLine, ctx),
        KeyBinding::new("escape", Stop, ctx),
    ]
}

/// The bindings the kit needs, once per app: the composer field's own and
/// the pane's.
pub(crate) fn init(cx: &mut App) {
    struct Installed;
    impl gpui::Global for Installed {}
    if cx.has_global::<Installed>() {
        return;
    }
    bezel_ui::input::init(cx);
    cx.bind_keys(bindings());
    cx.set_global(Installed);
}

/// What a permission key does now: nothing unless a permission waits and its
/// answers show. The field under the caret binds Cmd+Backspace itself (delete
/// to line start), so the pane takes that action first while one waits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PermissionKey {
    Allow,
    Deny,
}

pub(crate) fn permission_answer(
    key: PermissionKey,
    answers_shown: bool,
    always: bool,
) -> Option<super::model::Answer> {
    use super::model::Answer;
    if !answers_shown {
        return None;
    }
    Some(match (key, always) {
        (PermissionKey::Allow, true) => Answer::AllowAlways,
        (PermissionKey::Allow, false) => Answer::Allow,
        (PermissionKey::Deny, _) => Answer::Deny,
    })
}
