use super::*;
fn gesture() -> Gesture {
    Gesture {
        id: "f8da3f73-66c3-4621-bf6f-547ee1d5fd1c".into(),
        target: SplitTarget {
            window: WindowLink {
                live_session_id: "live-session.01234567890123456789".into(),
                link_id: format!("window-link.{}", "a".repeat(32)),
                expected_semantic_window_id: "window".into(),
                link_revision: 1,
            },
            layout_id: "b987f903-e864-43dd-8591-8d0a464ca6e8".into(),
            split_id: "e01ce8ee-74d8-40d0-9a59-a096050a6ade".into(),
            boundary: 40,
        },
        axis: Axis::Cols,
        desired: 41,
        released: true,
        operation: None,
        successor: None,
        deadline: 100,
        geometry_requested: false,
        cancelled: false,
    }
}
#[test]
fn cancellation_retains_submitted_correlation_but_discards_unsent_gesture() {
    let mut state = DividerState {
        active: Some(gesture()),
        ..Default::default()
    };
    state.cancel();
    assert!(!state.busy());
    assert_eq!(
        state.publication().map(|p| p.phase),
        Some(SplitPhase::Cancelled)
    );
    let mut sent = gesture();
    sent.operation = Some("submitted".into());
    state.active = Some(sent);
    state.cancel();
    assert!(state.busy());
    assert!(
        state
            .active
            .as_ref()
            .is_some_and(|g| g.cancelled && g.operation.as_deref() == Some("submitted"))
    );
}
#[test]
fn pending_publication_never_exposes_successor_as_observed_target() {
    let mut state = DividerState {
        active: Some(gesture()),
        ..Default::default()
    };
    state.publish(SplitPhase::Pending);
    assert!(state.publication().is_some_and(|p| p.target.is_none()));
    state.publish(SplitPhase::Settled);
    assert!(
        state
            .publication()
            .is_some_and(|p| p.target.as_ref().is_some_and(|t| t.boundary == 40))
    );
}

fn update() -> Update {
    Update {
        panes: Default::default(),
        window: None,
        inputs: vec![],
        controls: vec![],
        intents: vec![],
        viewports: vec![],
        geometry_timeouts: vec![],
        intent_timeouts: vec![],
        presence_revision: None,
        selection: None,
        graphics: vec![],
        graphics_placements: Default::default(),
        cell_pixels: false,
        precise_cell_pixels: false,
        unavailable: Default::default(),
        faulted: Default::default(),
    }
}
#[test]
fn cancelled_sent_gesture_finishes_without_current_scope() {
    let mut g = gesture();
    g.operation = Some("sent".into());
    let mut state = DividerState {
        active: Some(g),
        ..Default::default()
    };
    state.cancel();
    let revision = state.revision;
    state.cancel();
    assert_eq!(state.revision, revision);
    state.finish_cancelled(&update(), 99);
    assert!(state.busy());
    let mut result = update();
    result.intent_timeouts.push("sent".into());
    state.finish_cancelled(&result, 99);
    assert!(!state.busy());
    assert_eq!(
        state.publication().map(|p| p.phase),
        Some(SplitPhase::Cancelled)
    );
}
#[test]
fn cancelled_sent_gesture_expires_without_receipt() {
    let mut g = gesture();
    g.operation = Some("sent".into());
    let mut state = DividerState {
        active: Some(g),
        ..Default::default()
    };
    state.cancel();
    state.finish_cancelled(&update(), 100);
    assert!(!state.busy());
    assert_eq!(
        state.publication().map(|p| p.phase),
        Some(SplitPhase::Cancelled)
    );
}

#[test]
fn canonical_resource_requires_exact_members_and_rectangles()
-> Result<(), Box<dyn std::error::Error>> {
    let layout: Layout = serde_json::from_value(serde_json::json!({
        "type":"layout","semanticWindowId":"window","windowName":"test",
        "currentWindow":true,"cols":80,"rows":24,"zoomed":false,
        "paneBorderStatus":"off","modeKeys":"emacs",
        "panes":[{"pane":"pane","left":0,"top":0,"width":80,"height":24,"active":true}]
    }))?;
    let resource = SplitLayout {
        version: 1,
        window: gesture().target.window,
        layout_id: gesture().target.layout_id,
        cols: 80,
        rows: 24,
        panes: vec![tmux_control::SplitPane {
            semantic_pane_id: "pane".into(),
            left: 0,
            top: 0,
            width: 80,
            height: 24,
        }],
        splits: vec![],
    };
    assert!(matches_geometry(&resource, &layout));
    let mut changed = layout.clone();
    changed.panes[0].pane = Some("replacement".into());
    assert!(!matches_geometry(&resource, &changed));
    changed = layout.clone();
    changed.panes[0].width = 79;
    assert!(!matches_geometry(&resource, &changed));
    changed = layout.clone();
    changed.zoomed = true;
    assert!(!matches_geometry(&resource, &changed));
    changed = layout.clone();
    changed.panes[0].active = false;
    changed.panes[0].display_name = Some("renamed".into());
    assert!(same_geometry(&layout, &changed));
    changed.panes[0].top = 1;
    assert!(!same_geometry(&layout, &changed));
    Ok(())
}

mod live {
    #![allow(clippy::unwrap_used)]
    use super::super::super::*;
    use super::*;
    use crate::{
        tmux_delivery::{Store, decode_compact},
        tmux_native_session::CommittedIdentity,
    };
    use serde_json::Value;
    use std::{
        net::TcpListener,
        sync::mpsc,
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    const GEN: &str = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";
    const OP: &str = "b987f903-e864-43dd-8591-8d0a464ca6e8";
    const TOKEN: &str = "f8da3f73-66c3-4621-bf6f-547ee1d5fd1c";
    fn authority() -> Value {
        json!({"generation":GEN,"session":"session","revision":1,"owners":{"input":"native.test","focus":null,"geometry":null},"nativeGeometryYieldUntilMs":0,"clients":[]})
    }
    fn populate(controller: &mut Controller) {
        controller.policy.ready(Some("native.test"), true).unwrap();
        controller.ready = true;
        controller.policy.presence(true, OP, TOKEN, 0).unwrap();
        controller.policy.accept_json(&serde_json::to_vec(&json!({"type":"authority-receipt","requestId":OP,"authority":"input","status":"granted","lease":{"generation":GEN,"session":"session","clientId":"native.test","authority":"input","token":TOKEN,"revision":1},"snapshot":authority()})).unwrap()).unwrap();
        let vectors: Vec<Value> =
            serde_json::from_str(include_str!("tmux_delivery/tests/vectors.json")).unwrap();
        let mut store = Store::default();
        store
            .apply(
                decode_compact(vectors[0]["wire"].as_str().unwrap().as_bytes()).unwrap(),
                vectors[0]["canonicalHash"].as_str().unwrap(),
            )
            .unwrap();
        for pane in ["left", "right"] {
            let lifetime = Lifetime {
                generation: GEN.into(),
                incarnation: format!("birth-{pane}"),
            };
            controller
                .policy
                .bind_lifetime(pane, Some(lifetime.clone()))
                .unwrap();
            controller.current.insert(
                pane.into(),
                Arc::new(CommittedPane {
                    snapshot: store.snapshot().cloned(),
                    identity: Arc::new(CommittedIdentity {
                        generation: GEN.into(),
                        incarnation: lifetime.incarnation,
                        delivery_nonce: TOKEN.into(),
                        canonical_revision: 1,
                        canonical_state_hash: vectors[0]["canonicalHash"].as_str().unwrap().into(),
                    }),
                }),
            );
        }
        controller.topology.apply_control(&serde_json::value::to_raw_value(&json!({"type":"layout","semanticWindowId":"window.one","windowName":"Window","currentWindow":true,"cols":9,"rows":2,"zoomed":false,"paneBorderStatus":"off","modeKeys":null,"panes":[{"pane":"left","left":0,"top":0,"width":4,"height":2,"active":true},{"pane":"right","left":5,"top":0,"width":4,"height":2,"active":false}]})).unwrap()).unwrap();
        controller.cached_window = controller
            .presentation
            .update(&controller.topology, &controller.current, true)
            .unwrap();
        controller.actionable = true;
    }
    fn fixture() -> (
        Controller,
        mpsc::Receiver<Value>,
        mpsc::Sender<Value>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (observed_tx, observed) = mpsc::channel();
        let (response, response_rx) = mpsc::channel::<Value>();
        let peer = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            #[allow(clippy::result_large_err)]
            let mut socket = tungstenite::accept_hdr(
                stream,
                |_request: &tungstenite::handshake::server::Request,
                 mut response: tungstenite::handshake::server::Response| {
                    response.headers_mut().insert(
                        "Sec-WebSocket-Protocol",
                        tmux_stream::SUBPROTOCOL.parse().unwrap(),
                    );
                    Ok(response)
                },
            )
            .unwrap();
            let _redeem = socket.read().unwrap();
            socket.send(tungstenite::Message::Text(json!({"type":"ready","protocolVersion":2,"daemonInstanceId":GEN,"requestId":OP,"panes":["left","right"],"effectiveViewerMode":"interactive","connectionClientId":"native.test","inputLifetime":true,"authority":authority()}).to_string().into())).unwrap();
            while let Ok(message) = socket.read() {
                if let tungstenite::Message::Text(text) = message {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    observed_tx.send(value).unwrap();
                    if let Ok(response) = response_rx.recv_timeout(Duration::from_secs(3)) {
                        if socket
                            .send(tungstenite::Message::Text(response.to_string().into()))
                            .is_err()
                        {
                            break;
                        }
                    } else {
                        break;
                    }
                } else if message.is_close() {
                    break;
                }
            }
        });
        let handoff = Handoff::parse(&serde_json::to_vec(&json!({"descriptor":{"protocolVersion":2,"webSocketUrl":format!("ws://127.0.0.1:{port}/v2/terminal/pane-streams/redeem"),"subprotocol":tmux_stream::SUBPROTOCOL,"redemptionTicket":format!("ps2_{}","a".repeat(43)),"daemonInstanceId":GEN,"requestId":OP,"expiresAt":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64+30000,"panes":["left","right"],"effectiveViewerMode":"interactive"},"origin":"http://127.0.0.1:4000","hostClientId":"native.test","workspaceName":"workspace","selectedPane":"left"})).unwrap()).unwrap();
        let mut controller = Controller::spawn(handoff).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let state = controller.session.drain().unwrap();
            if matches!(state.status, Status::Ready(_)) {
                break;
            }
            if let Status::Failed(error) = state.status {
                panic!("{error}");
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(1));
        }
        populate(&mut controller);
        (controller, observed, response, peer)
    }

    #[test]
    fn focus_cycle_preserves_metadata_and_never_resizes() {
        let (mut c, observed, _response, peer) = fixture();
        c.topology.apply_control(&serde_json::value::to_raw_value(&json!({
        "type":"layout-snapshot","topologyEpoch":1,"layouts":[{
        "type":"layout","semanticWindowId":"window.one","currentWindow":true,
        "cols":9,"rows":2,"zoomed":false,"paneBorderStatus":"off",
        "panes":[{"pane":"left","left":0,"top":0,"width":4,"height":2,"active":true},{"pane":"right","left":5,"top":0,"width":4,"height":2,"active":false}]
        }],"windowLinks":{"liveSessionId":"live-session.01234567890123456789",
        "linkRevision":1,"activeLinkId":format!("window-link.{}","a".repeat(32)),
        "links":[{"linkId":format!("window-link.{}","a".repeat(32)),"semanticWindowId":"window.one","displayIndex":0}]}
    })).unwrap()).unwrap();
        let mut state = DividerState::default();
        state.observe(&mut c, &update(), 0).unwrap();
        assert!(state.take_read().is_some());
        let sequence = state.read_sequence;
        state.rebind_request().unwrap();
        assert_eq!(state.take_read().map(|r| r.sequence), Some(sequence + 1));
        let sequence = state.read_sequence;
        let lifetime = state.lifetime.clone();
        c.desired_presence = Some((false, 1));
        state.cancel();
        state.observe(&mut c, &update(), 1).unwrap();
        assert!(state.take_read().is_none());
        assert_eq!(state.read_sequence, sequence);
        assert_eq!(state.lifetime, lifetime);
        assert!(
            state
                .begin(&mut c, TOKEN, gesture().target, Axis::Cols, 1)
                .is_err()
        );
        c.desired_presence = None;
        state.observe(&mut c, &update(), 2).unwrap();
        assert!(state.take_read().is_none());
        assert_eq!(state.read_sequence, sequence);
        assert!(observed.try_recv().is_err());
        state.resource = Some(SplitLayout {
            version: 1,
            window: state.scope.as_ref().unwrap().window.clone(),
            layout_id: gesture().target.layout_id,
            cols: 9,
            rows: 2,
            panes: vec![],
            splits: vec![],
        });
        state.rebind_request().unwrap();
        assert!(state.take_read().is_none());
        assert!(state.resource().is_some());
        assert_eq!(state.read_sequence, sequence);
        c.retire();
        peer.join().unwrap();
    }

    /// A controller with the layout and links of one two-pane window, and a
    /// divider state holding the first read of that window, already taken.
    fn scoped() -> (
        Controller,
        mpsc::Sender<Value>,
        thread::JoinHandle<()>,
        DividerState,
        u64,
    ) {
        let (mut c, _observed, response, peer) = fixture();
        c.topology.apply_control(&serde_json::value::to_raw_value(&json!({
            "type":"layout-snapshot","topologyEpoch":1,"layouts":[{
            "type":"layout","semanticWindowId":"window.one","currentWindow":true,
            "cols":9,"rows":2,"zoomed":false,"paneBorderStatus":"off",
            "panes":[{"pane":"left","left":0,"top":0,"width":4,"height":2,"active":true},{"pane":"right","left":5,"top":0,"width":4,"height":2,"active":false}]
            }],"windowLinks":{"liveSessionId":"live-session.01234567890123456789",
            "linkRevision":1,"activeLinkId":format!("window-link.{}","a".repeat(32)),
            "links":[{"linkId":format!("window-link.{}","a".repeat(32)),"semanticWindowId":"window.one","displayIndex":0}]}
        })).unwrap()).unwrap();
        assert!(c.owns(Authority::Input));
        let mut state = DividerState::default();
        state.observe(&mut c, &update(), 0).unwrap();
        let first = state.take_read().unwrap().sequence;
        (c, response, peer, state, first)
    }
    fn resource(window: WindowLink) -> SplitLayout {
        SplitLayout {
            version: 1,
            window,
            layout_id: gesture().target.layout_id,
            cols: 9,
            rows: 2,
            panes: ["left", "right"]
                .iter()
                .zip([0, 5])
                .map(|(pane, left)| tmux_control::SplitPane {
                    semantic_pane_id: (*pane).into(),
                    left,
                    top: 0,
                    width: 4,
                    height: 2,
                })
                .collect(),
            splits: vec![tmux_control::SplitBoundary {
                split_id: gesture().target.split_id,
                axis: Axis::Cols,
                boundary: 4,
                start: 0,
                length: 2,
            }],
        }
    }
    /// Observes at `now` and returns the sequence of any read that issues.
    fn read_at(c: &mut Controller, state: &mut DividerState, now: u64) -> Option<u64> {
        state.observe(c, &update(), now).unwrap();
        state.take_read().map(|read| read.sequence)
    }

    #[test]
    fn a_failed_read_is_retried_without_a_geometry_change_and_stops_on_success() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        assert_eq!(read_at(&mut c, &mut state, 1), None, "no tight retry");
        assert_eq!(
            read_at(&mut c, &mut state, 500),
            None,
            "first delay is 500 ms"
        );
        let second = read_at(&mut c, &mut state, 501).unwrap();
        assert_eq!(second, first + 1);
        assert_eq!(read_at(&mut c, &mut state, 502), None, "one read at a time");
        let window = state.scope.as_ref().unwrap().window.clone();
        assert!(
            state
                .accept_resource(&mut c, second, resource(window))
                .unwrap()
        );
        assert!(state.resource().is_some(), "handles can be issued again");
        for now in [1_000, 100_000, 10_000_000] {
            assert_eq!(
                read_at(&mut c, &mut state, now),
                None,
                "no polling on success"
            );
        }
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_success_restarts_the_delay_for_the_next_lost_read() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        let second = read_at(&mut c, &mut state, 501).unwrap();
        state.read_failed(second);
        assert_eq!(read_at(&mut c, &mut state, 502), None);
        let third = read_at(&mut c, &mut state, 1_502).unwrap();
        let window = state.scope.as_ref().unwrap().window.clone();
        assert!(
            state
                .accept_resource(&mut c, third, resource(window))
                .unwrap()
        );
        // As a settled gesture does: the next read replaces the installed layout.
        state.resource = None;
        state.rebind_request().unwrap();
        let fourth = state.take_read().unwrap().sequence;
        state.read_failed(fourth);
        assert_eq!(read_at(&mut c, &mut state, 2_000), None);
        assert_eq!(read_at(&mut c, &mut state, 2_500), Some(fourth + 1));
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_response_dropped_as_not_actionable_is_read_again() {
        let (mut c, _response, peer, mut state, first) = scoped();
        let window = state.scope.as_ref().unwrap().window.clone();
        c.actionable = false;
        assert!(
            !state
                .accept_resource(&mut c, first, resource(window.clone()))
                .unwrap()
        );
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        assert_eq!(
            read_at(&mut c, &mut state, 5_000),
            None,
            "waits until actionable"
        );
        c.actionable = true;
        let second = read_at(&mut c, &mut state, 5_001).unwrap();
        assert!(
            state
                .accept_resource(&mut c, second, resource(window))
                .unwrap()
        );
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_stale_response_does_not_schedule_another_read() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        let second = read_at(&mut c, &mut state, 501).unwrap();
        state.read_failed(first);
        let window = state.scope.as_ref().unwrap().window.clone();
        assert!(
            !state
                .accept_resource(&mut c, first, resource(window))
                .unwrap()
        );
        assert_eq!(read_at(&mut c, &mut state, 502), None);
        assert_eq!(
            read_at(&mut c, &mut state, 59_000),
            None,
            "the current read is still open"
        );
        assert_eq!(state.read_sequence, second);
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_window_that_always_refuses_backs_off_to_one_read_a_minute() {
        let (mut c, _response, peer, mut state, first) = scoped();
        let mut sequence = first;
        let mut reads = Vec::new();
        state.read_failed(sequence);
        // Polled every 100 ms for ten minutes, as the worker does at most.
        let mut now = 1;
        while now <= 600_000 {
            if let Some(next) = read_at(&mut c, &mut state, now) {
                reads.push(now);
                sequence = next;
                state.read_failed(sequence);
            }
            now += 100;
        }
        let gaps: Vec<u64> = reads.windows(2).map(|pair| pair[1] - pair[0]).collect();
        assert!(gaps.iter().all(|gap| *gap <= 60_200), "{gaps:?}");
        assert!(gaps.windows(2).all(|pair| pair[1] >= pair[0]), "{gaps:?}");
        assert_eq!(gaps.first().map(|gap| gap / 1_000), Some(1), "{gaps:?}");
        assert!(
            gaps.iter().rev().take(5).all(|gap| *gap >= 60_000),
            "{gaps:?}"
        );
        // Seven quick reads, then one a minute: about 17 in ten minutes.
        assert!(reads.len() <= 18, "{} reads: {reads:?}", reads.len());
        assert!(reads.len() >= 12, "{} reads: {reads:?}", reads.len());
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_background_window_holds_a_due_retry_until_it_returns() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        c.desired_presence = Some((false, 1));
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        assert_eq!(
            read_at(&mut c, &mut state, 600_000),
            None,
            "no reads in the background"
        );
        c.desired_presence = None;
        assert_eq!(read_at(&mut c, &mut state, 600_001), Some(first + 1));
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_read_that_never_answers_is_issued_again_after_the_worker_limit() {
        let (mut c, _response, peer, mut state, first) = scoped();
        assert_eq!(
            read_at(&mut c, &mut state, 59_999),
            None,
            "the daemon may take 45 s"
        );
        assert_eq!(read_at(&mut c, &mut state, 60_000), None);
        assert_eq!(read_at(&mut c, &mut state, 60_501), Some(first + 1));
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_retry_never_disturbs_an_accepted_gesture() {
        let (mut c, _response, peer, mut state, first) = scoped();
        let mut accepted = gesture();
        accepted.operation = Some("accepted".into());
        accepted.deadline = u64::MAX;
        state.active = Some(accepted);
        state.read_failed(first);
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        assert_eq!(read_at(&mut c, &mut state, 600_000), None);
        assert!(state.busy(), "the gesture survives a failed read");
        state.active = None;
        assert_eq!(read_at(&mut c, &mut state, 600_001), Some(first + 1));
        c.retire();
        peer.join().unwrap();
    }

    #[test]
    fn a_geometry_change_restarts_the_backoff_and_replaces_the_due_retry() {
        let (mut c, _response, peer, mut state, first) = scoped();
        let mut sequence = first;
        let mut now = 1;
        for _ in 0..6 {
            state.read_failed(sequence);
            assert_eq!(read_at(&mut c, &mut state, now), None);
            let next = (now..now + 60_001)
                .step_by(100)
                .find_map(|at| {
                    now = at;
                    read_at(&mut c, &mut state, at)
                })
                .unwrap();
            sequence = next;
        }
        state.read_failed(sequence);
        c.topology.apply_control(&serde_json::value::to_raw_value(&json!({
            "type":"layout-snapshot","topologyEpoch":2,"layouts":[{
            "type":"layout","semanticWindowId":"window.one","currentWindow":true,
            "cols":9,"rows":2,"zoomed":false,"paneBorderStatus":"off",
            "panes":[{"pane":"left","left":0,"top":0,"width":5,"height":2,"active":true},{"pane":"right","left":6,"top":0,"width":3,"height":2,"active":false}]
            }],"windowLinks":{"liveSessionId":"live-session.01234567890123456789",
            "linkRevision":1,"activeLinkId":format!("window-link.{}","a".repeat(32)),
            "links":[{"linkId":format!("window-link.{}","a".repeat(32)),"semanticWindowId":"window.one","displayIndex":0}]}
        })).unwrap()).unwrap();
        now += 1;
        let moved = read_at(&mut c, &mut state, now).unwrap();
        assert_eq!(
            read_at(&mut c, &mut state, now + 59_000),
            None,
            "the old retry is gone"
        );
        state.read_failed(moved);
        assert_eq!(read_at(&mut c, &mut state, now + 59_001), None);
        assert_eq!(
            read_at(&mut c, &mut state, now + 59_501),
            Some(moved + 1),
            "the delay starts over"
        );
        c.retire();
        peer.join().unwrap();
    }

    /// A gesture whose resize tmux applied: the receipt named `successor`,
    /// and only the read of the new layout is outstanding.
    fn applied(state: &DividerState) -> Gesture {
        let window = state.scope.as_ref().unwrap().window.clone();
        let mut applied = gesture();
        applied.target.window = window.clone();
        applied.successor = Some(SplitSuccessor {
            resource: resource(window),
            split_id: gesture().target.split_id,
        });
        applied.deadline = 5_000;
        applied
    }

    /// #740: tmux applied the resize and the receipt said so. The read of the
    /// new layout fails once, as it does while the daemon's own view of the
    /// window is still settling. That is not a failed drag: the read is tried
    /// again inside the gesture's deadline, and the drag settles.
    #[test]
    fn an_applied_resize_survives_a_failed_read_of_its_new_layout() {
        let (mut c, _response, peer, mut state, first) = scoped();
        let window = state.scope.as_ref().unwrap().window.clone();
        state.active = Some(applied(&state));
        state.read_failed(first);
        assert!(state.busy(), "tmux applied it: one lost read is not Failed");
        assert_eq!(read_at(&mut c, &mut state, 1), None, "no tight retry");
        assert!(state.busy());
        let second = read_at(&mut c, &mut state, 502).unwrap();
        assert_eq!(second, first + 1);
        assert!(
            state
                .accept_resource(&mut c, second, resource(window))
                .unwrap()
        );
        state.observe(&mut c, &update(), 600).unwrap();
        assert!(!state.busy());
        let settled = state.publication().unwrap();
        assert_eq!(settled.phase, SplitPhase::Settled);
        assert_eq!(settled.boundary, 4);
        c.retire();
        peer.join().unwrap();
    }

    /// The same wait is bounded: reads that keep failing end the gesture as
    /// Failed at its deadline, and a gesture tmux never acknowledged still
    /// fails on the first lost read.
    #[test]
    fn an_applied_resize_whose_layout_is_never_read_fails_at_its_deadline() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.active = Some(applied(&state));
        let mut sequence = first;
        let mut reads = 0;
        let mut out = true;
        for now in (0..5_000).step_by(50) {
            if std::mem::take(&mut out) {
                state.read_failed(sequence);
            }
            if let Some(next) = read_at(&mut c, &mut state, now) {
                sequence = next;
                reads += 1;
                out = true;
            }
            assert!(state.busy(), "{now}");
        }
        assert_eq!(reads, 3, "500 ms, 1 s and 2 s after each loss");
        state.observe(&mut c, &update(), 5_000).unwrap();
        assert!(!state.busy());
        assert_eq!(
            state.publication().map(|p| p.phase),
            Some(SplitPhase::Failed)
        );
        // No receipt: the read was the gesture's only way forward.
        let mut waiting = gesture();
        waiting.id = uuid::Uuid::new_v4().to_string();
        waiting.deadline = u64::MAX;
        state.active = Some(waiting);
        state.read_failed(sequence);
        assert!(!state.busy());
        assert_eq!(
            state.publication().map(|p| p.phase),
            Some(SplitPhase::Failed)
        );
        c.retire();
        peer.join().unwrap();
    }

    /// #734 (review of #333): a due retry waits while an advisory layout
    /// disagrees with the last authoritative snapshot.
    #[test]
    fn a_due_retry_waits_for_layout_authority() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        assert_eq!(read_at(&mut c, &mut state, 1), None);
        c.topology.apply_control(&serde_json::value::to_raw_value(&json!({
            "type":"layout","semanticWindowId":"window.one","currentWindow":true,
            "cols":9,"rows":2,"zoomed":false,"paneBorderStatus":"off",
            "panes":[{"pane":"left","left":0,"top":0,"width":5,"height":2,"active":true},{"pane":"right","left":6,"top":0,"width":3,"height":2,"active":false}]
        })).unwrap()).unwrap();
        assert!(c.topology.awaiting_authority());
        assert_eq!(
            read_at(&mut c, &mut state, 5_000),
            None,
            "no read of a layout that is about to be replaced"
        );
        c.retire();
        peer.join().unwrap();
    }

    /// #734 (review of #333): a read issued for another reason (the request
    /// advanced) replaces the lost one. The loss is then settled: no second
    /// read follows it 500 ms later while the new one is still out.
    #[test]
    fn a_newly_issued_read_clears_the_loss_it_replaces() {
        let (mut c, _response, peer, mut state, first) = scoped();
        state.read_failed(first);
        state.rebind_request().unwrap();
        assert_eq!(state.take_read().map(|r| r.sequence), Some(first + 1));
        for now in [1, 501, 2_000, 30_000] {
            assert_eq!(read_at(&mut c, &mut state, now), None, "{now}");
        }
        c.retire();
        peer.join().unwrap();
    }
}

#[test]
fn request_rebind_does_not_replay_active_gesture_or_unscoped_read() -> Result<(), Error> {
    let mut state = DividerState::default();
    state.rebind_request()?;
    assert!(state.take_read().is_none());
    state.active = Some(gesture());
    state.rebind_request()?;
    assert!(state.take_read().is_none());
    assert_eq!(state.read_sequence, 0);
    Ok(())
}

#[test]
fn local_rejection_is_bounded_and_preserves_accepted_gesture() {
    let mut state = DividerState::default();
    state.reject("not-an-id", 40);
    assert!(state.publication().is_none());
    let id = gesture().id;
    state.reject(&id, 40);
    assert_eq!(
        state.publication().map(|p| p.phase),
        Some(SplitPhase::Failed)
    );
    assert!(state.publication().is_some_and(|p| p.target.is_none()));
    let mut pending = gesture();
    pending.operation = Some("accepted".into());
    state.active = Some(pending);
    state.publish(SplitPhase::Pending);
    state.reject(&id, 41);
    assert!(state.busy());
    assert_eq!(
        state.publication().map(|p| p.phase),
        Some(SplitPhase::Pending)
    );
    assert!(state.matches_gesture(&id));
    assert!(!state.matches_gesture("another"));
}
