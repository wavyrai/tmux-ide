#![allow(clippy::unwrap_used)]
//! Live (card #720): a pane is split into the viewed session from another tmux
//! client, then closed again. The stream must carry on each time, keeping its
//! frame, and typing must land after each change. The harness splits after
//! `TOPOLOGY_SPLIT_READY` and closes after `TOPOLOGY_CLOSE_READY`, writing
//! `split-done` and `close-done`.
use super::*;
use crate::tmux_snapshot::keys::Input;

fn take(bridge: &Bridge) -> Option<State> {
    let taken = bridge.mailbox.lock().unwrap().take();
    taken.map(|state| state.unwrap_or_else(|| panic!("native browser closed")))
}
fn until(bridge: &Bridge, label: &str, limit: Duration, done: impl Fn(&State) -> bool) -> State {
    let started = Instant::now();
    let mut last: Option<State> = None;
    loop {
        assert!(
            started.elapsed() < limit,
            "timed out at {label}, last {:?}",
            last.as_ref().map(|s| (
                s.request,
                &s.selected_pane,
                s.input_ready,
                s.frame.is_some(),
                &s.status
            ))
        );
        match take(bridge) {
            Some(s) if done(&s) => return s,
            Some(s) => last = Some(s),
            None if last.as_ref().is_some_and(&done) => return last.take().unwrap(),
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    }
}

fn contains(state: &State, needle: &str) -> bool {
    state.frame.as_ref().is_some_and(|frame| {
        let view = frame.view();
        (0..usize::from(view.height())).any(|y| {
            view.row(y).is_some_and(|cells| {
                cells
                    .iter()
                    .map(|cell| cell.symbol.as_str())
                    .collect::<String>()
                    .contains(needle)
            })
        })
    })
}
/// Type a line into the selected pane after the split, as the owner would.
fn type_line(bridge: &Bridge, state: &State) -> bool {
    use std::sync::atomic::{AtomicU32, Ordering};
    static TYPED: AtomicU32 = AtomicU32::new(0);
    let marker = format!("after-change-{}", TYPED.fetch_add(1, Ordering::Relaxed));
    let pane = state.selected_pane.clone().unwrap();
    let Some(target) = state.input_targets.iter().find(|t| t.id == pane) else {
        return false;
    };
    for input in [
        Input::Text(format!("printf 'typed-%s\\n' {marker}")),
        Input::Key("Enter".into()),
    ] {
        bridge
            .commands
            .send(Command::Input {
                request: state.request,
                id: pane.clone(),
                input_target: Some(target.token.clone()),
                input,
            })
            .unwrap();
    }
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(15) {
        if take(bridge).is_some_and(|s| contains(&s, &format!("typed-{marker}"))) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

/// Wait for the session to show `panes` panes, ready and not reconnecting.
/// Records each distinct state, and any publication of this request without a
/// frame (the existing panes must keep their frames).
fn settle(
    bridge: &Bridge,
    request: u64,
    panes: usize,
    signal: &std::path::Path,
) -> (Option<u128>, Option<State>, serde_json::Value) {
    let started = Instant::now();
    let (mut trail, mut frameless, mut max_attempt, mut signalled) =
        (Vec::<String>::new(), 0u64, 0u32, None);
    while started.elapsed() < Duration::from_secs(60) {
        if signalled.is_none() && signal.exists() {
            signalled = Some(started.elapsed().as_millis());
        }
        if let Some(s) = take(bridge) {
            max_attempt = max_attempt.max(s.reconnect_attempt.unwrap_or(0));
            if s.request == request && s.frame.is_none() {
                frameless += 1;
            }
            let line = format!(
                "r={} panes={} frame={} ready={} attempt={:?} {}",
                s.request,
                s.panes.len(),
                s.frame.is_some(),
                s.input_ready,
                s.reconnect_attempt,
                s.status.chars().take(80).collect::<String>()
            );
            if trail
                .last()
                .is_none_or(|l: &String| l.split_once(' ').map(|x| x.1) != Some(line.as_str()))
            {
                trail.push(format!("{} ms {line}", started.elapsed().as_millis()));
            }
            if signalled.is_some()
                && s.request == request
                && s.input_ready
                && s.reconnect_attempt.is_none()
                && s.panes.len() == panes
            {
                let at = started.elapsed().as_millis();
                let report = serde_json::json!({
                    "signalledAtMs": signalled, "settledAtMs": at, "maxAttempt": max_attempt,
                    "frameless": frameless, "trail": trail,
                });
                return (Some(at), Some(s), report);
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let report = serde_json::json!({
        "signalledAtMs": signalled, "settledAtMs": null, "maxAttempt": max_attempt,
        "frameless": frameless, "trail": trail,
    });
    (None, None, report)
}

#[test]
#[ignore = "requires a scratch daemon and a harness that splits and closes a pane"]
fn a_pane_split_in_or_closed_from_outside_keeps_the_open_stream() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let signals = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SIGNAL_DIR").unwrap());
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let home = until(&bridge, "Home", Duration::from_secs(30), |s| {
        s.home_phase == HomePhase::Live && s.session_catalog_complete && !s.sessions.is_empty()
    });
    let request = home.request + 1;
    bridge
        .commands
        .send(Command::Session {
            request,
            id: home.sessions[0].id.clone(),
        })
        .unwrap();
    let live = until(&bridge, "session", Duration::from_secs(30), |s| {
        s.request == request && s.frame.is_some() && s.input_ready && !s.panes.is_empty()
    });
    let before = live.panes.len();
    eprintln!("TOPOLOGY_SPLIT_READY");
    let (split, after_split, split_report) =
        settle(&bridge, request, before + 1, &signals.join("split-done"));
    let split_typed = after_split.as_ref().is_some_and(|s| type_line(&bridge, s));
    eprintln!("TOPOLOGY_CLOSE_READY");
    let (close, after_close, close_report) = if split.is_some() {
        settle(&bridge, request, before, &signals.join("close-done"))
    } else {
        (None, None, serde_json::Value::Null)
    };
    let close_typed = after_close.as_ref().is_some_and(|s| type_line(&bridge, s));
    eprintln!(
        "TOPOLOGY_LIVE {}",
        serde_json::json!({
            "panesBefore": before,
            "split": split_report, "typedAfterSplit": split_typed,
            "close": close_report, "typedAfterClose": close_typed,
        })
    );
    owner.shutdown().unwrap();
    assert!(
        split.is_some() && split_typed,
        "the stream did not carry on after a split"
    );
    assert!(
        close.is_some() && close_typed,
        "the stream did not carry on after a close"
    );
    // Review #720 N1: the existing panes keep their frames throughout.
    for (phase, report) in [("split", &split_report), ("close", &close_report)] {
        assert_eq!(
            report["frameless"], 0,
            "{phase}: a publication dropped the frame"
        );
    }
}

/// The selected pane is replaced from outside: another client splits a new
/// pane in, then kills the selected one. The stream must move to the pane that
/// remains, not keep reconnecting to the one that is gone.
#[test]
#[ignore = "requires a scratch daemon and a harness that replaces the selected pane"]
fn the_selected_pane_replaced_from_outside_moves_to_the_pane_left() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let signals = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SIGNAL_DIR").unwrap());
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let home = until(&bridge, "Home", Duration::from_secs(30), |s| {
        s.home_phase == HomePhase::Live && s.session_catalog_complete && !s.sessions.is_empty()
    });
    let request = home.request + 1;
    bridge
        .commands
        .send(Command::Session {
            request,
            id: home.sessions[0].id.clone(),
        })
        .unwrap();
    let live = until(&bridge, "session", Duration::from_secs(30), |s| {
        s.request == request && s.frame.is_some() && s.input_ready && !s.panes.is_empty()
    });
    let original = live.selected_pane.clone().unwrap();
    eprintln!("TOPOLOGY_REPLACE_READY");
    let (replaced, after, report) = settle(&bridge, request, 1, &signals.join("replace-done"));
    let moved = after
        .as_ref()
        .is_some_and(|s| s.selected_pane.as_deref() != Some(original.as_str()));
    let typed = after
        .as_ref()
        .is_some_and(|s| moved && type_line(&bridge, s));
    eprintln!(
        "TOPOLOGY_LIVE {}",
        serde_json::json!({"replace": report, "moved": moved, "typedAfterReplace": typed})
    );
    owner.shutdown().unwrap();
    assert!(
        replaced.is_some() && moved,
        "the stream stayed on the replaced pane"
    );
    assert!(typed, "typing did not land in the remaining pane");
    assert_eq!(report["frameless"], 0, "a publication dropped the frame");
}

/// PM, 17 Nov: in the 0.1.18 soak an inactive window's split showed neither an
/// in-place follow nor a disconnect. A window that is not the key window must
/// still follow a pane change, so the new pane is there as soon as the window
/// is activated, with no reconnect.
#[test]
#[ignore = "requires a scratch daemon and a harness that splits a pane"]
fn a_pane_split_while_the_window_is_inactive_is_there_when_it_is_activated() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let signals = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SIGNAL_DIR").unwrap());
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let home = until(&bridge, "Home", Duration::from_secs(30), |s| {
        s.home_phase == HomePhase::Live && s.session_catalog_complete && !s.sessions.is_empty()
    });
    let request = home.request + 1;
    bridge
        .commands
        .send(Command::Session {
            request,
            id: home.sessions[0].id.clone(),
        })
        .unwrap();
    let live = until(&bridge, "session", Duration::from_secs(30), |s| {
        s.request == request && s.frame.is_some() && s.input_ready && !s.panes.is_empty()
    });
    let before = live.panes.len();
    bridge
        .commands
        .send(Command::Presence {
            active: false,
            revision: 1,
        })
        .unwrap();
    until(&bridge, "inactive", Duration::from_secs(10), |s| {
        !s.input_ready
    });
    eprintln!("TOPOLOGY_SPLIT_READY");
    // While inactive: every pane count, reconnect and frame seen for 3 s after
    // the split.
    let started = Instant::now();
    while !signals.join("split-done").exists() {
        assert!(started.elapsed() < Duration::from_secs(30), "no split");
        std::thread::sleep(Duration::from_millis(5));
    }
    let split_at = Instant::now();
    let (mut inactive_panes, mut attempts, mut frameless) = (Vec::<usize>::new(), 0u32, 0u64);
    while split_at.elapsed() < Duration::from_secs(3) {
        if let Some(s) = take(&bridge) {
            if inactive_panes.last() != Some(&s.panes.len()) {
                inactive_panes.push(s.panes.len());
            }
            attempts = attempts.max(s.reconnect_attempt.unwrap_or(0));
            frameless += u64::from(s.request == request && s.frame.is_none());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    // Still inactive: the pane is closed again from outside.
    let closing = std::env::var_os("TMUX_IDE_TEST_INACTIVE_CLOSE").is_some();
    let mut closed_panes = Vec::<usize>::new();
    if closing {
        eprintln!("TOPOLOGY_CLOSE_READY");
        let started = Instant::now();
        while !signals.join("close-done").exists() {
            assert!(started.elapsed() < Duration::from_secs(30), "no close");
            std::thread::sleep(Duration::from_millis(5));
        }
        let closed_at = Instant::now();
        while closed_at.elapsed() < Duration::from_secs(3) {
            if let Some(s) = take(&bridge) {
                if closed_panes.last() != Some(&s.panes.len()) {
                    closed_panes.push(s.panes.len());
                }
                attempts = attempts.max(s.reconnect_attempt.unwrap_or(0));
                frameless += u64::from(s.request == request && s.frame.is_none());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    let expected = if closing { before } else { before + 1 };
    let activated = Instant::now();
    bridge
        .commands
        .send(Command::Presence {
            active: true,
            revision: 2,
        })
        .unwrap();
    let mut shown_after = None;
    let mut ready_after = None;
    while activated.elapsed() < Duration::from_secs(10) && ready_after.is_none() {
        if let Some(s) = take(&bridge) {
            attempts = attempts.max(s.reconnect_attempt.unwrap_or(0));
            frameless += u64::from(s.request == request && s.frame.is_none());
            if shown_after.is_none() && s.request == request && s.panes.len() == expected {
                shown_after = Some(activated.elapsed().as_millis());
            }
            if s.request == request && s.panes.len() == expected && s.input_ready {
                ready_after = Some(activated.elapsed().as_millis());
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    eprintln!(
        "TOPOLOGY_LIVE {}",
        serde_json::json!({
            "panesBefore": before, "panesWhileInactive": inactive_panes,
            "panesAfterInactiveClose": closed_panes,
            "shownAfterActivateMs": shown_after, "readyAfterActivateMs": ready_after,
            "maxAttempt": attempts, "frameless": frameless,
        })
    );
    owner.shutdown().unwrap();
    assert_eq!(attempts, 0, "the split reconnected the stream");
    assert_eq!(frameless, 0, "a publication dropped the frame");
    assert!(
        inactive_panes.contains(&(before + 1)),
        "the inactive window did not follow the split: {inactive_panes:?}"
    );
    assert!(
        !closing || closed_panes.contains(&before),
        "the inactive window did not follow the close: {closed_panes:?}"
    );
    assert!(
        ready_after.is_some_and(|ms| ms < 1000),
        "the new pane was not there at once after activation: {ready_after:?}"
    );
}

/// The `tick-N` numbers the frame shows, from top to bottom. One may follow
/// typed text in its row.
fn ticks(state: &State) -> Vec<u64> {
    let Some(frame) = &state.frame else {
        return Vec::new();
    };
    let view = frame.view();
    (0..usize::from(view.height()))
        .filter_map(|y| view.row(y))
        .filter_map(|cells| {
            let row: String = cells.iter().map(|cell| cell.symbol.as_str()).collect();
            row.trim_end().rsplit_once("tick-")?.1.parse().ok()
        })
        .collect()
}

/// Card #1155: the window on screen moves to another session and back, and
/// the daemon has that session open too. For a moment the window belongs to
/// both, so the daemon takes the stream's input back and does not offer it
/// again. The app must ask for it: it takes keys again well before it would
/// replace a stream that has no input (10 s), and the pane that came back
/// shows its output with nothing missing or doubled.
#[test]
#[ignore = "requires a scratch daemon and a harness that moves a window away and back"]
fn a_window_moved_to_another_session_and_back_takes_input_again() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let signals = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SIGNAL_DIR").unwrap());
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let home = until(&bridge, "Home", Duration::from_secs(30), |s| {
        s.home_phase == HomePhase::Live && s.session_catalog_complete && s.sessions.len() == 2
    });
    let mut live = None;
    // The other session first, so the daemon has both open.
    let order = [&home.sessions[1], &home.sessions[0]];
    for (request, session) in (home.request + 1..).zip(order) {
        let id = session.id.clone();
        bridge
            .commands
            .send(Command::Session { request, id })
            .unwrap();
        live = Some(until(&bridge, "session", Duration::from_secs(30), |s| {
            s.request == request && s.frame.is_some() && s.input_ready && !s.panes.is_empty()
        }));
    }
    let moved = live.unwrap().selected_pane.unwrap();
    eprintln!(
        "TOPOLOGY_MOVE_READY {}",
        serde_json::json!([moved, home.sessions[0].label, home.sessions[1].label])
    );
    let back = signals.join("move-done");
    let started = Instant::now();
    let mut last: Option<State> = None;
    while !back.exists() {
        assert!(started.elapsed() < Duration::from_secs(60), "no move");
        last = take(&bridge).or(last);
        std::thread::sleep(Duration::from_millis(5));
    }
    // The topology settles: input is back for good, not only until the
    // daemon has seen the return.
    let (returned, mut ready_since, mut attempts) = (Instant::now(), None, 0u32);
    let settled = loop {
        if let Some(s) = take(&bridge) {
            attempts = attempts.max(s.reconnect_attempt.unwrap_or(0));
            last = Some(s);
        }
        let ready = last.as_ref().is_some_and(|s| s.input_ready);
        ready_since = ready.then(|| ready_since.unwrap_or_else(Instant::now));
        if ready_since.is_some_and(|at| at.elapsed() > Duration::from_secs(2)) {
            break Some(returned.elapsed().as_millis() - 2000);
        }
        if returned.elapsed() > Duration::from_secs(8) {
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let mut state = last.unwrap();
    let typed = settled.is_some() && type_line(&bridge, &state);
    // The pane that came back is chosen, if the app moved off it.
    if state.selected_pane.as_ref() != Some(&moved) {
        bridge
            .commands
            .send(Command::Pane {
                request: state.request + 1,
                id: moved.clone(),
            })
            .unwrap();
    }
    state = until(&bridge, "the moved pane", Duration::from_secs(20), |s| {
        s.selected_pane.as_ref() == Some(&moved) && s.input_ready && !ticks(s).is_empty()
    });
    let first = ticks(&state);
    let shown = until(&bridge, "new output", Duration::from_secs(10), |s| {
        ticks(s).last() > first.last().map(|n| n + 5).as_ref()
    });
    let shown = ticks(&shown);
    let whole = shown.windows(2).all(|pair| pair[1] == pair[0] + 1);
    let typed_moved = type_line(&bridge, &state);
    eprintln!(
        "TOPOLOGY_LIVE {}",
        serde_json::json!({
            "inputAfterReturnMs": settled, "attempts": attempts, "typed": typed,
            "ticks": [shown.first(), shown.last()], "whole": whole, "typedInMoved": typed_moved,
        })
    );
    owner.shutdown().unwrap();
    assert!(settled.is_some(), "no input 8 s after the window came back");
    assert_eq!(attempts, 0, "the stream was replaced");
    assert!(typed && typed_moved, "typing did not land");
    assert!(
        whole,
        "output of the moved pane is missing or doubled: {shown:?}"
    );
}

/// Card #1173: a person types at the moment the window on screen is linked
/// into another session the daemon has open too. The daemon closes the stream
/// on those keys and refuses to open the session while the window is shared.
/// The terminal stays on screen all that time, says the keys were not sent,
/// and takes input again once the link is gone. The harness checks that no
/// other pane got the keys. A link that stays longer than the app waits ends
/// on Home, which says why.
#[test]
#[ignore = "requires a scratch daemon and a harness that links a window for a while"]
fn typing_as_the_window_is_linked_elsewhere_stays_in_the_terminal() {
    use crate::tmux_snapshot::browser::Surface;
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let signals = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SIGNAL_DIR").unwrap());
    let quiet = std::env::var_os("TMUX_IDE_TEST_LINK_QUIET").is_some();
    let stays = std::env::var_os("TMUX_IDE_TEST_LINK_STAYS").is_some();
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let home = until(&bridge, "Home", Duration::from_secs(30), |s| {
        s.home_phase == HomePhase::Live && s.session_catalog_complete && s.sessions.len() == 2
    });
    let mut live = None;
    let order = [&home.sessions[1], &home.sessions[0]];
    for (request, session) in (home.request + 1..).zip(order) {
        let id = session.id.clone();
        bridge
            .commands
            .send(Command::Session { request, id })
            .unwrap();
        live = Some(until(&bridge, "session", Duration::from_secs(30), |s| {
            s.request == request && s.frame.is_some() && s.input_ready && !s.panes.is_empty()
        }));
    }
    let live = live.unwrap();
    let pane = live.selected_pane.clone().unwrap();
    let token = (live.input_targets.iter().find(|t| t.id == pane))
        .map(|t| t.token.clone())
        .unwrap();
    eprintln!(
        "TOPOLOGY_LINK_READY {}",
        serde_json::json!([pane, home.sessions[0].label, home.sessions[1].label])
    );
    let (linked, unlinked) = (signals.join("link-done"), signals.join("unlink-done"));
    let started = Instant::now();
    while !linked.exists() {
        assert!(started.elapsed() < Duration::from_secs(30), "no link");
        std::thread::sleep(Duration::from_millis(1));
    }
    if !quiet {
        for input in [
            Input::Text("printf 'keys-%s\\n' meant-for-one-pane".into()),
            Input::Key("Enter".into()),
        ] {
            bridge
                .commands
                .send(Command::Input {
                    request: live.request,
                    id: pane.clone(),
                    input_target: Some(token.clone()),
                    input,
                })
                .unwrap();
        }
    }
    let typed_at = Instant::now();
    let (mut trail, mut home_at, mut said) = (Vec::<String>::new(), None, false);
    let mut notice = None;
    let (mut frameless, mut returned, mut ready_since) = (0u64, None, None::<Instant>);
    let mut last: Option<State> = None;
    let back = loop {
        if returned.is_none() && unlinked.exists() {
            returned = Some(Instant::now());
        }
        if let Some(s) = take(&bridge) {
            let at = typed_at.elapsed().as_millis();
            if s.surface == Surface::Home && home_at.is_none() {
                home_at = Some(at);
                notice = s.home_notice.clone();
            }
            said |= s.reconnect_keys_lost;
            frameless += u64::from(s.frame.is_none());
            let line = format!(
                "{:?} frame={} ready={} lost={} {} {:?}",
                s.surface,
                s.frame.is_some(),
                s.input_ready,
                s.reconnect_keys_lost,
                s.status,
                s.home_notice
            );
            if trail
                .last()
                .is_none_or(|l| l.split_once(" ms ").map(|x| x.1) != Some(line.as_str()))
            {
                trail.push(format!("{at} ms {line}"));
            }
            last = Some(s);
        }
        let ready = last.as_ref().is_some_and(|s| s.input_ready);
        ready_since = ready.then(|| ready_since.unwrap_or_else(Instant::now));
        if stays && home_at.is_some() {
            break None;
        }
        if let Some(returned) = returned {
            if ready_since.is_some_and(|at| at.elapsed() > Duration::from_secs(1)) {
                break Some(returned.elapsed().as_millis() - 1000);
            }
            if returned.elapsed() > Duration::from_secs(26) {
                break None;
            }
        }
        assert!(typed_at.elapsed() < Duration::from_secs(120), "no unlink");
        std::thread::sleep(Duration::from_millis(2));
    };
    let state = last.unwrap();
    let same = state.selected_pane.as_ref() == Some(&pane);
    // The daemon may take the keys just before it sees the link: then they ran.
    let ran = contains(&state, "keys-meant-for-one-pane");
    let typed = back.is_some() && type_line(&bridge, &state);
    eprintln!(
        "TOPOLOGY_LIVE {}",
        serde_json::json!({
            "homeAtMs": home_at, "inputAfterUnlinkMs": back, "samePane": same, "typed": typed,
            "saidNotSent": said, "ran": ran, "frameless": frameless, "trail": trail,
        })
    );
    owner.shutdown().unwrap();
    if stays {
        // From the first refusal: about 11 s in when nothing was typed.
        assert!(home_at.is_some_and(|ms| ms >= 30_000), "{home_at:?}");
        let notice = notice.unwrap_or_default();
        assert!(notice.contains("shares windows with another"), "{notice}");
        return;
    }
    assert_eq!(home_at, None, "the app left the terminal for Home");
    assert!(back.is_some(), "no input 26 s after the link was gone");
    assert!(same && typed, "typing did not land in the same pane");
    assert_eq!(frameless, 0, "the terminal lost its picture");
    assert!(
        quiet || said != ran,
        "the keys ran: {ran}, the app said that they were not sent: {said}"
    );
}
