#![allow(clippy::unwrap_used)]
use super::*;

fn next_state(mailbox: &Mailbox) -> Option<State> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(state) = mailbox.lock().unwrap().take() {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "native transport did not publish"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}
#[test]
fn typed_backend_moves_ordered_commands_and_closes_when_owner_disconnects() {
    let (events, receiver) = mpsc::sync_channel(8);
    let (commands, output) = mpsc::sync_channel(8);
    let bridge = start_events(Default::default(), receiver, true, move || {
        move |command| {
            commands
                .try_send(command)
                .map_err(|_| Error::Invalid("owner closed"))
        }
    });
    events
        .send(Incoming::Catalog(Box::new(State {
            request: 6,
            status: "Native catalog ready".into(),
            ..State::default()
        })))
        .unwrap();
    let state = next_state(&bridge.mailbox).unwrap();
    assert_eq!(state.request, 6);
    assert_eq!(state.status, "Native catalog ready");
    assert!(!state.input_ready);
    bridge
        .commands
        .send(Command::Session {
            request: 7,
            id: "live-session.fixture".into(),
        })
        .unwrap();
    bridge
        .commands
        .send(Command::Refresh { request: 8 })
        .unwrap();
    assert!(
        matches!(output.recv_timeout(Duration::from_secs(5)).unwrap(), Command::Session {request:7,id} if id=="live-session.fixture")
    );
    assert!(matches!(
        output.recv_timeout(Duration::from_secs(5)).unwrap(),
        Command::Refresh { request: 8 }
    ));
    // Dropping the typed event source must retire the terminal loop even without
    // a JSON EOF adapter or an explicit Closed event.
    drop(events);
    while next_state(&bridge.mailbox).is_some() {}
    assert!(matches!(
        output.recv_timeout(Duration::from_secs(5)),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
}
#[test]
fn typed_backend_command_failure_closes_the_authoritative_mailbox() {
    let (_events, receiver) = mpsc::sync_channel(8);
    let bridge = start_events(Default::default(), receiver, true, || {
        |_| Err(Error::Invalid("owner unavailable"))
    });
    bridge.commands.send(Command::Home { request: 1 }).unwrap();
    assert!(next_state(&bridge.mailbox).is_none());
}

#[test]
fn delayed_catalog_cannot_replace_a_newer_navigation() {
    let (events, receiver) = mpsc::sync_channel(8);
    let bridge = start_events(Default::default(), receiver, true, || |_| Ok(()));
    events
        .send(Incoming::Catalog(Box::new(State {
            request: 7,
            status: "Current pane".into(),
            ..State::default()
        })))
        .unwrap();
    assert_eq!(next_state(&bridge.mailbox).unwrap().request, 7);
    events
        .send(Incoming::Catalog(Box::new(State {
            request: 6,
            status: "Old pane".into(),
            ..State::default()
        })))
        .unwrap();
    bridge
        .commands
        .send(Command::Presence {
            active: true,
            revision: 4,
        })
        .unwrap();
    let state = next_state(&bridge.mailbox).unwrap();
    assert_eq!(state.request, 7);
    assert_eq!(state.status, "Current pane");
    drop(events);
}

/// Commands pile up while the owner is slow. Past the bound the newest are refused
/// with a notice; the terminal loop and its mailbox stay alive.
///
/// The owner blocks on every command until the test opens its gate, and says
/// when it does. While it blocks, the loop takes no commands, so the test
/// fills the command channel to the brim before each step. The queue grows by
/// a full channel per step whatever the scheduler does (#918).
#[test]
fn a_full_pending_queue_refuses_commands_and_keeps_the_loop() {
    let (_events, receiver) = mpsc::sync_channel(8);
    let (gate, opened) = mpsc::channel::<()>();
    let (entered, waiting) = mpsc::channel::<()>();
    let (seen, forwarded) = mpsc::channel();
    let bridge = start_events(Default::default(), receiver, true, move || {
        move |command| {
            let _ = entered.send(());
            // Once the test drops the gate this returns at once.
            let _ = opened.recv();
            let _ = seen.send(command);
            Ok(())
        }
    });
    let wait_for_owner = || {
        assert!(
            waiting.recv_timeout(Duration::from_secs(5)).is_ok(),
            "the loop never handed the owner a command"
        );
    };
    let fill = |commands: &mpsc::SyncSender<Command>, sent: &mut u64| loop {
        match commands.try_send(Command::Refresh { request: *sent }) {
            Ok(()) => *sent += 1,
            Err(mpsc::TrySendError::Full(_)) => break,
            Err(mpsc::TrySendError::Disconnected(_)) => panic!("the terminal loop exited"),
        }
    };
    let mut sent = 0;
    bridge
        .commands
        .send(Command::Refresh { request: sent })
        .unwrap();
    sent += 1;
    wait_for_owner();
    let mut refused = false;
    // Each step queues a full channel and admits one command, so the queue
    // passes MAX_PENDING within a few steps.
    for _ in 0..MAX_PENDING {
        fill(&bridge.commands, &mut sent);
        gate.send(()).unwrap();
        // The next command reaches the owner only after the loop published
        // the step that admitted this one. A refusal is published one step
        // after it happens, so later steps may refuse more.
        wait_for_owner();
        let next = bridge.mailbox.lock().unwrap().take();
        match next {
            Some(Some(state)) => refused = state.status == PENDING_REFUSED,
            Some(None) => panic!("the terminal loop exited"),
            None => {}
        }
        if refused {
            break;
        }
    }
    assert!(refused, "no refusal notice was published");
    drop(gate);
    // The loop admitted a command after the step that refused, so the queue
    // has room for one more, and it reaches the owner after everything kept.
    bridge
        .commands
        .send(Command::Refresh { request: 999 })
        .unwrap();
    let mut delivered = Vec::new();
    loop {
        match forwarded.recv_timeout(Duration::from_secs(5)) {
            Ok(Command::Refresh { request: 999 }) => break,
            Ok(Command::Refresh { request }) => delivered.push(request),
            Ok(_) => panic!("the owner got a command that was never sent"),
            Err(_) => panic!("the loop stopped forwarding after the refusal"),
        }
    }
    // Some were refused, the rest arrive in the order they were sent, and the
    // refused ones are the newest: every command up to a full queue is kept.
    assert!(delivered.len() < usize::try_from(sent).unwrap());
    assert!(delivered.windows(2).all(|pair| pair[0] < pair[1]));
    let kept = u64::try_from(MAX_PENDING).unwrap();
    assert_eq!(&delivered[..=MAX_PENDING], (0..=kept).collect::<Vec<_>>());
    assert!(!matches!(bridge.mailbox.lock().unwrap().take(), Some(None)));
}

/// #646: a browser pane's header (its address, title and history) is read
/// while the window is in front, whether or not the terminal takes input
/// yet. Input readiness gates what is sent to a page, not what is read.
#[test]
fn browser_controls_are_read_while_input_is_not_ready() {
    let (events, receiver) = mpsc::sync_channel(8);
    let (commands, output) = mpsc::sync_channel(64);
    let bridge = start_events(Default::default(), receiver, true, move || {
        move |command| {
            commands
                .try_send(command)
                .map_err(|_| Error::Invalid("owner closed"))
        }
    });
    let pane = |id: &str, icon: Option<&str>| Choice {
        pane_count: None,
        id: id.into(),
        label: id.into(),
        window_id: Some("window".into()),
        window_label: None,
        largest_window: None,
        browser_icon: icon.map(str::to_owned),
        display_name_source: None,
    };
    events
        .send(Incoming::Catalog(Box::new(State {
            request: 6,
            panes: vec![pane("shell", None), pane("browser", Some("globe"))],
            selected_pane: Some("shell".into()),
            input_ready: false,
            ..State::default()
        })))
        .unwrap();
    let state = next_state(&bridge.mailbox).unwrap();
    assert!(!state.input_ready);
    let deadline = Instant::now() + Duration::from_secs(5);
    let read = loop {
        match output.recv_timeout(Duration::from_millis(50)) {
            Ok(Command::BrowserControls {
                request,
                id,
                command: None,
            }) => break (request, id),
            Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {
                assert!(Instant::now() < deadline, "the header was never read");
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => panic!("the worker stopped"),
        }
    };
    assert_eq!(read, (6, "browser".to_owned()));
    // Behind another window nothing is read.
    bridge
        .commands
        .send(Command::Presence {
            active: false,
            revision: 1,
        })
        .unwrap();
    // The worker passes the change on once it has taken it: only what
    // follows that was sent from the background.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match output.recv_timeout(Duration::from_millis(50)) {
            Ok(Command::Presence { active: false, .. }) => break,
            Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {
                assert!(Instant::now() < deadline, "the worker never went back");
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => panic!("the worker stopped"),
        }
    }
    std::thread::sleep(Duration::from_millis(1600));
    assert!(
        !output
            .try_iter()
            .any(|command| matches!(command, Command::BrowserControls { .. })),
        "a window in the background reads no header"
    );
}
