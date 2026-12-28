//! The pane's decisions as pure functions (#895 owner decisions, 30 Nov 2026).
use crate::chat_kit::{
    fixtures,
    keys::{PermissionKey, permission_answer},
    model::*,
    rows::caret_lit,
};
use gpui::px;
use std::time::Duration;

fn idle() -> ViewModel {
    ViewModel {
        turn: Turn::Idle,
        permission: None,
        ..fixtures::state(1)
    }
}

#[test]
fn an_idle_chat_sends_only_a_draft() {
    let vm = idle();
    assert_eq!(vm.primary(true), Primary::Send { ready: false });
    assert_eq!(vm.primary(false), Primary::Send { ready: true });
    assert_eq!(vm.send_kind(true), None);
    assert_eq!(vm.send_kind(false), Some(SendKind::Prompt));
}

/// Decision 7: Stop while the composer is empty, Send once there is a draft,
/// and that Send steers the running turn.
#[test]
fn a_running_turn_shows_stop_until_there_is_a_draft_which_steers() {
    let vm = fixtures::state(1);
    assert_eq!(vm.turn, Turn::Running);
    assert_eq!(vm.primary(true), Primary::Stop);
    assert_eq!(vm.primary(false), Primary::Send { ready: true });
    assert_eq!(vm.send_kind(false), Some(SendKind::Steer));
    assert_eq!(vm.hint(true), "Type to steer this turn");
}

/// Decision 9: after a daemon restart the empty composer's button is
/// Resume, and a message resumes too.
#[test]
fn an_interrupted_chat_resumes_from_the_button_or_a_message() {
    let vm = fixtures::state(3);
    assert_eq!(vm.turn, Turn::Interrupted);
    assert_eq!(vm.primary(true), Primary::Resume);
    assert_eq!(vm.primary(false), Primary::Send { ready: true });
    assert_eq!(vm.send_kind(false), Some(SendKind::Resume));
}

/// Decision 1: a message sent while a permission waits denies it and
/// redirects the agent, and the placeholder says so.
#[test]
fn a_message_while_a_permission_waits_denies_and_redirects() {
    let vm = fixtures::state(2);
    // The turn is paused on the user: no Stop, and the paste hint until a
    // draft, which the hint then says denies and redirects.
    assert_eq!(vm.turn, Turn::Running);
    assert_eq!(vm.primary(true), Primary::Send { ready: false });
    assert_eq!(vm.primary(false), Primary::Send { ready: true });
    assert_eq!(vm.hint(true), idle_hint());
    assert_eq!(
        vm.hint(false),
        "Sending denies the request and redirects Claude Code"
    );
    assert_eq!(vm.send_kind(false), Some(SendKind::DenyAndRedirect));
    assert_eq!(
        vm.placeholder(),
        "Send a message to deny and redirect Claude Code"
    );
    assert_eq!(idle().placeholder(), "Message Claude Code");
}

/// Decision 8: while the machine is away nothing sends and the permission
/// shows without answers.
#[test]
fn an_away_machine_sends_nothing_and_hides_the_answers() {
    let vm = fixtures::state(4);
    assert!(vm.away());
    assert!(vm.permission.is_some());
    assert!(!vm.answers_shown());
    assert_eq!(vm.primary(false), Primary::Send { ready: false });
    assert_eq!(vm.send_kind(false), None);
    assert_eq!(
        vm.placeholder(),
        "spark is away. You can send again when it's back."
    );
    assert_eq!(vm.hint(true), idle_hint());
}

/// Decision 2: Cmd+Return allows, Cmd+Backspace denies, only while the
/// answers show; Always allow turns the allow into an always.
#[test]
fn permission_keys_answer_only_while_the_answers_show() {
    use PermissionKey::*;
    assert_eq!(permission_answer(Allow, true, false), Some(Answer::Allow));
    assert_eq!(
        permission_answer(Allow, true, true),
        Some(Answer::AllowAlways)
    );
    assert_eq!(permission_answer(Deny, true, true), Some(Answer::Deny));
    assert_eq!(permission_answer(Allow, false, false), None);
    assert_eq!(permission_answer(Deny, false, false), None);
}

/// Decision 3: the meta row folds below 620 px, not at it.
#[test]
fn the_meta_row_folds_below_620_px() {
    assert!(compact(px(619.9)));
    assert!(compact(px(400.)));
    assert!(!compact(px(620.)));
    assert!(!compact(px(900.)));
}

/// Decision 4: the machine shows for a remote chat, or with more than one
/// machine connected.
#[test]
fn the_machine_chip_shows_for_a_remote_chat_or_several_machines() {
    let mut vm = idle();
    vm.machines_connected = 1;
    assert!(!vm.shows_machine());
    vm.machines_connected = 2;
    assert!(vm.shows_machine());
    vm.machines_connected = 1;
    vm.machine = Machine {
        name: "spark".into(),
        local: false,
    };
    assert!(vm.shows_machine());
}

/// Decision 11: "New chat" until the first message, then that message,
/// until the agent sends a title.
#[test]
fn the_title_falls_back_from_the_agent_to_the_first_message_to_new_chat() {
    let mut vm = fixtures::state(5);
    assert_eq!(vm.title(), "New chat");
    vm.title = Some("   ".into());
    assert_eq!(vm.title(), "New chat");
    // A picture sent alone has no words to name the chat.
    vm.items = vec![Item::User {
        text: " \n\t ".into(),
        images: Vec::new(),
    }];
    assert_eq!(vm.title(), "New chat");
    vm.items = vec![
        Item::Notice(Notice::Resumed),
        Item::User {
            text: " \n ".into(),
            images: Vec::new(),
        },
        Item::User {
            text: "  Fix the\nflaky   test ".into(),
            images: Vec::new(),
        },
        Item::User {
            text: "second".into(),
            images: Vec::new(),
        },
    ];
    assert_eq!(vm.title(), "Fix the flaky test");
    vm.title = Some("Flaky reconnect test".into());
    assert_eq!(vm.title(), "Flaky reconnect test");
}

#[test]
fn a_long_first_message_is_cut_to_one_short_line() {
    let mut vm = fixtures::state(5);
    vm.items = vec![Item::User {
        text: "word ".repeat(40),
        images: Vec::new(),
    }];
    let title = vm.title();
    assert!(title.ends_with('…'), "{title}");
    assert!(title.chars().count() <= 61, "{title}");
}

#[test]
fn a_fold_names_what_its_steps_did_and_flags_a_failure() {
    let step = |kind, status| Step {
        kind,
        verb: String::new(),
        subject: String::new(),
        detail: None,
        status,
        diff: None,
    };
    let steps = vec![
        step(ToolKind::Read, StepStatus::Done),
        step(ToolKind::Read, StepStatus::Done),
        step(ToolKind::Search, StepStatus::Done),
    ];
    assert_eq!(
        fold_summary(&steps),
        "3 steps · read 2 files, searched once"
    );
    assert!(!fold_failed(&steps));
    let mut failed = steps.clone();
    failed.push(step(ToolKind::Execute, StepStatus::Failed));
    assert_eq!(
        fold_summary(&failed),
        "4 steps · read 2 files, searched once, ran 1 command"
    );
    assert!(fold_failed(&failed));
    assert_eq!(fold_summary(&steps[..1]), "1 step · read 1 file");
}

#[test]
fn a_diff_counts_its_added_and_removed_lines() {
    let ViewModel { items, .. } = fixtures::state(3);
    let diff = items
        .iter()
        .find_map(|item| match item {
            Item::Tools { steps } => steps.iter().find_map(|s| s.diff.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(diff.counts(), (5, 2));
}

#[test]
fn the_caret_is_lit_for_the_first_half_of_each_blink() {
    let period = Duration::from_millis(1000);
    assert!(caret_lit(Duration::ZERO, period));
    assert!(caret_lit(Duration::from_millis(499), period));
    assert!(!caret_lit(Duration::from_millis(500), period));
    assert!(caret_lit(Duration::from_millis(1000), period));
}

/// The idle hint for this build: the paste hint only while the composer
/// takes pictures (`composer::IMAGE_INPUT`, #900).
fn idle_hint() -> &'static str {
    match crate::chat_kit::composer::IMAGE_INPUT {
        true => "Paste or drop images",
        false => "",
    }
}

#[test]
fn an_unsaved_history_says_why_and_what_to_do() {
    use herdr_client::tmux_daemon::SavingReason::*;
    let folder = "/chats/chat_a";
    let vm = |reason, local| ViewModel {
        unsaved: Some(Unsaved {
            reason,
            folder: Some(folder.into()),
        }),
        machine: match local {
            true => Machine::this_mac(),
            false => Machine {
                name: "devbox".into(),
                local,
            },
        },
        ..idle()
    };
    for (reason, here, there, names_folder) in [
        (
            DiskFull,
            "The disk is full. Free some space and saving continues by itself.",
            "The disk on devbox is full. Free some space and saving continues by itself.",
            false,
        ),
        (
            NotAllowed,
            "tmux-ide isn't allowed to write to its folder.",
            "tmux-ide isn't allowed to write to its folder on devbox.",
            true,
        ),
        (
            FolderGone,
            "Its folder is gone and can't be made again.",
            "Its folder on devbox is gone and can't be made again.",
            true,
        ),
        (
            Other,
            "tmux-ide can't write to its folder.",
            "tmux-ide can't write to its folder on devbox.",
            true,
        ),
    ] {
        assert_eq!(vm(reason, true).unsaved_reason().as_deref(), Some(here));
        assert_eq!(vm(reason, false).unsaved_reason().as_deref(), Some(there));
        let named = vm(reason, true).unsaved_folder().map(str::to_owned);
        assert_eq!(named, names_folder.then(|| folder.to_owned()));
    }
    assert_eq!(idle().unsaved_reason(), None);
    let away = ViewModel {
        unsaved: vm(DiskFull, true).unsaved,
        ..fixtures::state(4)
    };
    assert_eq!(away.unsaved_reason(), None, "it may be old");
}
