#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_handoff::ServerScope;
fn scope() -> ServerScope {
    ServerScope {
        server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
        generation: "d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
    }
}
fn selection() -> TerminalSelection {
    TerminalSelection {
        workspace_name: "fixture".into(),
        live_session_id: "live-session.0123456789abcdef0123".into(),
        selected_pane: "pane.first".into(),
        visible_panes: vec!["pane.first".into(), "pane.second".into()],
        mode: ViewerMode::Interactive,
        window: None,
    }
}
fn descriptor(request: &str) -> serde_json::Value {
    serde_json::json!({"status":"issued","descriptor":{"protocolVersion":2,"webSocketUrl":"ws://127.0.0.1:4321/v2/terminal/pane-streams/redeem","subprotocol":"tmux-ide-pane-stream.v2","redemptionTicket":format!("ps2_{}","x".repeat(43)),"daemonInstanceId":scope().generation,"requestId":request,"expiresAt":9999999999999u64,"panes":["pane.second","pane.first"],"effectiveViewerMode":"interactive"}})
}
#[test]
fn exact_offer_accepts_reordered_panes_and_redacts_the_ticket() {
    let id = Uuid::new_v4().to_string();
    let value = descriptor(&id);
    let parsed = parse(
        &serde_json::to_vec(&value).unwrap(),
        &selection(),
        &scope(),
        &id,
        &url::Url::parse("http://127.0.0.1:4321/").unwrap(),
    )
    .unwrap();
    assert!(!format!("{parsed:?}").contains("ps2_"));
}
#[test]
fn wrong_origin_request_generation_panes_mode_and_expiry_fail_closed() {
    let id = Uuid::new_v4().to_string();
    for (field, value) in [
        (
            "webSocketUrl",
            serde_json::json!("ws://127.0.0.1:9999/v2/terminal/pane-streams/redeem"),
        ),
        ("requestId", serde_json::json!(Uuid::new_v4().to_string())),
        (
            "daemonInstanceId",
            serde_json::json!(Uuid::new_v4().to_string()),
        ),
        ("panes", serde_json::json!(["pane.first"])),
        ("effectiveViewerMode", serde_json::json!("read-only")),
        ("expiresAt", serde_json::json!(1)),
    ] {
        let mut response = descriptor(&id);
        response["descriptor"][field] = value;
        assert!(
            parse(
                &serde_json::to_vec(&response).unwrap(),
                &selection(),
                &scope(),
                &id,
                &url::Url::parse("http://127.0.0.1:4321/").unwrap()
            )
            .is_err(),
            "{field}"
        );
    }
}
#[test]
fn invalid_selections_cannot_reach_the_owner() {
    for pane in ["%1", "terminal.discovered.fake", "constructor", "pane:bad"] {
        let mut s = selection();
        s.selected_pane = pane.into();
        s.visible_panes = vec![pane.into()];
        assert!(s.validate().is_err(), "{pane}");
    }
    let mut s = selection();
    s.visible_panes.push(s.visible_panes[0].clone());
    assert!(s.validate().is_err());
}
#[test]
fn refusal_preserves_code_without_peer_text() {
    let value = serde_json::json!({"status":"error","error":{"code":"stream-unavailable","reason":"never expose ps2_private-material","retryable":true}});
    let error = parse(
        &serde_json::to_vec(&value).unwrap(),
        &selection(),
        &scope(),
        "request",
        &url::Url::parse("http://127.0.0.1:4321/").unwrap(),
    )
    .unwrap_err();
    assert!(matches!(
        error,
        Error::StreamRefused {
            code: IssueCode::AttachmentUnavailable,
            retryable: true
        }
    ));
    assert!(!format!("{error:?}").contains("private-material"));
}

/// #723. The daemon's schema allows nine numbers; one more and no stream can
/// be issued at all, by any daemon. 119 is offered wherever it fits. The one
/// offer that is already full (graphics, native surfaces and input) offers
/// 120 in place of 118, to a daemon that knows 120, and stays as it was for
/// any other: a daemon that predates 120 would give neither 118 nor 119.
#[test]
fn topology_in_place_is_offered_within_the_nine_number_bound() {
    for graphics in [false, true] {
        for local_images in [false, true] {
            for native_surfaces in [false, true] {
                for interactive in [false, true] {
                    for bundle in [false, true] {
                        let offer = offered_versions(
                            graphics,
                            local_images,
                            native_surfaces,
                            interactive,
                            bundle,
                        );
                        let case = (graphics, local_images, native_surfaces, interactive, bundle);
                        assert!(offer.len() <= 9, "{case:?}: {offer:?}");
                        let unique: std::collections::BTreeSet<_> = offer.iter().collect();
                        assert_eq!(unique.len(), offer.len(), "{case:?}");
                        let full = graphics && native_surfaces && interactive;
                        assert_eq!(offer.contains(&119), !full, "{case:?}: {offer:?}");
                        assert_eq!(offer.contains(&120), full && bundle, "{case:?}: {offer:?}");
                        assert_eq!(
                            offer.contains(&118),
                            graphics && !(full && bundle),
                            "{case:?}: {offer:?}"
                        );
                    }
                }
            }
        }
    }
    assert_eq!(
        offered_versions(true, false, false, true, true),
        [1, 101, 113, 118, 103, 104, 105, 106, 119]
    );
    assert_eq!(
        offered_versions(true, true, true, true, false),
        [1, 101, 114, 118, 103, 104, 116, 105, 106]
    );
    assert_eq!(
        offered_versions(true, true, true, true, true),
        [1, 101, 114, 120, 103, 104, 116, 105, 106]
    );
}

#[test]
fn only_a_daemon_release_that_knows_the_bundle_is_offered_it() {
    let [major, minor, patch] = TOPOLOGY_BUNDLE_SINCE;
    let version = |major: u64, minor: u64, patch: u64| format!("{major}.{minor}.{patch}");
    assert!(knows_topology_bundle(Some(&version(major, minor, patch))));
    assert!(knows_topology_bundle(Some(&version(
        major,
        minor,
        patch + 1
    ))));
    assert!(knows_topology_bundle(Some(&version(major, minor + 1, 0))));
    assert!(knows_topology_bundle(Some(&version(major + 1, 0, 0))));
    assert!(patch > 0, "the cases below need an earlier patch release");
    assert!(!knows_topology_bundle(Some(&version(
        major,
        minor,
        patch - 1
    ))));
    assert!(!knows_topology_bundle(Some(&version(
        major,
        minor - 1,
        patch + 5
    ))));
    assert!(!knows_topology_bundle(Some(&version(
        major - 1,
        minor + 5,
        patch + 5
    ))));
    // A build of the release that is not the release, an SSH daemon whose
    // version this side does not hold, and anything that is no version.
    let pre = format!("{}-rc.1", version(major, minor, patch));
    for unknown in [
        Some(pre.as_str()),
        None,
        Some(""),
        Some("2.9"),
        Some("2.9.x"),
        Some("v2.9.99"),
        Some("2.9.99.1"),
    ] {
        assert!(!knows_topology_bundle(unknown), "{unknown:?}");
    }
}

/// Review of 799ce7fc: the gate pinned in released versions, not only
/// relative to its own constant. 120 ships with daemon 2.9.25 (the owner holds
/// 2.9.25 for #723). A released daemon offered 120 would give neither 118 nor
/// 119, and a full interactive stream would silently lose zlib graphics,
/// browser icons and reader badges.
#[test]
fn released_daemons_before_2_9_25_keep_118_and_2_9_25_gets_120() {
    for released in ["2.9.22", "2.9.23", "2.9.24"] {
        assert!(!knows_topology_bundle(Some(released)), "{released}");
        let offer = offered_versions(
            true,
            true,
            true,
            true,
            knows_topology_bundle(Some(released)),
        );
        assert!(offer.contains(&118), "{released}: {offer:?}");
        assert!(
            !offer.contains(&119) && !offer.contains(&120),
            "{released}: {offer:?}"
        );
    }
    for knowing in ["2.9.25", "2.9.26", "2.10.0", "3.0.0"] {
        assert!(knows_topology_bundle(Some(knowing)), "{knowing}");
        let offer = offered_versions(true, true, true, true, knows_topology_bundle(Some(knowing)));
        assert!(
            offer.contains(&120) && !offer.contains(&118),
            "{knowing}: {offer:?}"
        );
    }
    for unknown in ["2.9.25-rc.1", "2.9.25+build", "not a version", "2.9"] {
        assert!(!knows_topology_bundle(Some(unknown)), "{unknown}");
        let offer = offered_versions(true, true, true, true, knows_topology_bundle(Some(unknown)));
        assert!(
            offer.contains(&118) && !offer.contains(&120),
            "{unknown}: {offer:?}"
        );
    }
}

/// #718: capability 123 (each layout pane's browser kind) is offered to a
/// daemon release that knows it, 2.9.26 or later, which also takes up to 16
/// numbers. Released daemons refuse a tenth number, so for them, for a
/// remote daemon (no version) and for anything that is not a plain release
/// number the offer stays exactly as it was. A surface source, which has no
/// header, never asks for it.
#[test]
fn the_browser_kind_is_offered_only_to_a_daemon_that_knows_it() {
    for graphics in [false, true] {
        for local_images in [false, true] {
            for native_surfaces in [false, true] {
                for interactive in [false, true] {
                    for version in [
                        None,
                        Some("2.9.24"),
                        Some("2.9.25"),
                        Some("2.9.26"),
                        Some("2.10.0"),
                        Some("3.0.0"),
                        Some("2.9.26-rc.1"),
                        Some("dev"),
                    ] {
                        let case = (
                            graphics,
                            local_images,
                            native_surfaces,
                            interactive,
                            version,
                        );
                        let before = offered_versions(
                            graphics,
                            local_images,
                            native_surfaces,
                            interactive,
                            knows_topology_bundle(version),
                        );
                        let offer = with_browser_kind(before.clone(), graphics, version);
                        let knows = matches!(version, Some("2.9.26" | "2.10.0" | "3.0.0"));
                        if graphics && knows {
                            assert_eq!(offer[..offer.len() - 1], before[..], "{case:?}");
                            assert_eq!(offer.last(), Some(&123), "{case:?}");
                            assert!(offer.len() <= 16, "{case:?}: {offer:?}");
                        } else {
                            assert_eq!(offer, before, "{case:?}");
                            assert!(offer.len() <= 9, "{case:?}: {offer:?}");
                        }
                    }
                }
            }
        }
    }
    // A full 2.9.26 offer gets no 17th number.
    let full: Vec<u32> = (200..216).collect();
    assert_eq!(with_browser_kind(full.clone(), true, Some("2.9.26")), full);
    assert_eq!(
        with_browser_kind(
            offered_versions(true, true, true, true, true),
            true,
            Some("2.9.26")
        ),
        [1, 101, 114, 120, 103, 104, 116, 105, 106, 123]
    );
}

/// #806: a window-scoped selection names its window only to a daemon that
/// knows window-scoped streams; a released daemon would refuse the field, so
/// the selection fails here instead. A whole-session selection is unchanged.
#[test]
fn window_selection_is_sent_only_to_a_daemon_that_knows_it() {
    let body = |selection: &TerminalSelection, version: Option<&str>| {
        issue_body("request", "generation", selection, &[118], version, false)
            .map(|body| serde_json::from_str::<serde_json::Value>(&body).unwrap())
    };
    let mut windowed = selection();
    windowed.window = Some("window.two".into());
    for knowing in ["2.9.26", "2.10.0", "3.0.0"] {
        let sent = body(&windowed, Some(knowing)).unwrap();
        assert_eq!(
            sent["stream"]["semanticWindowId"], "window.two",
            "{knowing}"
        );
        assert_eq!(
            sent["stream"]["panes"],
            serde_json::json!(["pane.first", "pane.second"])
        );
    }
    for older in [Some("2.9.25"), Some("2.9.26-rc.1"), Some("bad"), None] {
        assert!(body(&windowed, older).is_err(), "{older:?}");
    }
    for any in [Some("2.9.24"), Some("2.9.26"), None] {
        let sent = body(&selection(), any).unwrap();
        assert!(sent["stream"].get("semanticWindowId").is_none(), "{any:?}");
    }
}
#[test]
fn an_invalid_window_id_cannot_reach_the_owner() {
    for window in ["", "@1", "constructor", "terminal.discovered.fake", "w:1"] {
        let mut s = selection();
        s.window = Some(window.into());
        assert!(s.validate().is_err(), "{window:?}");
    }
    let mut s = selection();
    s.window = Some("window.two".into());
    assert!(s.validate().is_ok());
}

/// Capability 122 goes only to a daemon release that has it (2.9.27: the
/// released 2.9.26 lacks #435); older or unknown daemons keep the same offer
/// of at most nine numbers.
#[test]
fn history_on_demand_is_offered_only_from_2_9_27() {
    for (graphics, local, surfaces, interactive) in [
        (true, true, true, true),
        (true, false, false, true),
        (false, false, false, false),
    ] {
        let base = |version: &str| {
            offered_versions(
                graphics,
                local,
                surfaces,
                interactive,
                knows_topology_bundle(Some(version)),
            )
        };
        for knowing in ["2.9.27", "2.10.0", "3.0.0"] {
            let offer = with_partial_history(base(knowing), Some(knowing));
            assert_eq!(offer.last(), Some(&122), "{knowing}: {offer:?}");
            assert_eq!(offer[..offer.len() - 1], base(knowing)[..]);
            assert!(offer.len() <= 16);
        }
        for older in ["2.9.25", "2.9.26", "2.9.27-rc.1", "bad"] {
            let offer = with_partial_history(base(older), Some(older));
            assert!(
                !offer.contains(&122) && offer.len() <= 9,
                "{older}: {offer:?}"
            );
        }
        assert!(!with_partial_history(base("2.9.25"), None).contains(&122));
    }
}

/// Capability 124 (pipelined delivery) goes only to a daemon release that
/// has it (2.9.27); older or unknown daemons get the offer unchanged.
#[test]
fn pipelined_delivery_is_offered_only_from_2_9_27() {
    let base = || vec![1, 101, 114, 120, 103, 104, 116, 105, 106];
    for knowing in ["2.9.27", "2.10.0", "3.0.0"] {
        let offer = with_pipelining(base(), Some(knowing));
        assert_eq!(offer.last(), Some(&124), "{knowing}: {offer:?}");
        assert_eq!(offer[..offer.len() - 1], base()[..]);
    }
    for older in ["2.9.25", "2.9.26", "2.9.27-rc.1", "bad"] {
        assert_eq!(with_pipelining(base(), Some(older)), base(), "{older}");
    }
    assert_eq!(with_pipelining(base(), None), base());
    // Never past the 16 numbers a daemon takes.
    let full: Vec<u32> = (1..=16).collect();
    assert_eq!(with_pipelining(full.clone(), Some("2.9.27")), full);
}

/// The offer the issue request sends, with every step in place: 123 (#446),
/// then 122, then 124 for a daemon that knows each, and the released 2.9.25
/// offer unchanged. A merge that drops any step fails here.
#[test]
fn the_issue_offer_carries_browser_kind_then_history_on_demand() {
    let full = |version: &str| issue_versions(true, true, true, true, Some(version));
    assert_eq!(full("2.9.25"), [1, 101, 114, 120, 103, 104, 116, 105, 106]);
    assert_eq!(
        full("2.9.25"),
        offered_versions(
            true,
            true,
            true,
            true,
            knows_topology_bundle(Some("2.9.25"))
        )
    );
    assert_eq!(
        full("2.9.26"),
        [1, 101, 114, 120, 103, 104, 116, 105, 106, 123]
    );
    assert_eq!(
        full("2.9.27"),
        [1, 101, 114, 120, 103, 104, 116, 105, 106, 123, 122, 124]
    );
}
/// #895: capability 125 (the chat badge) goes to a header stream of a daemon
/// with the chat lane, last, after 124; never to a surface source, and never
/// to an older daemon, whose offer stays as it was.
#[test]
fn the_chat_badge_is_offered_only_to_a_daemon_with_the_chat_lane() {
    let full = |version: &str| issue_versions(true, true, true, true, Some(version));
    let released = [1, 101, 114, 120, 103, 104, 116, 105, 106, 123, 122, 124];
    assert_eq!(full("2.9.29"), released);
    assert_eq!(
        full("2.9.29-dev"),
        [1, 101, 114, 118, 103, 104, 116, 105, 106]
    );
    let mut with_chat = released.to_vec();
    with_chat.push(125);
    assert_eq!(full("2.9.30"), with_chat);
    assert_eq!(full("2.10.0"), with_chat);
    assert!(!issue_versions(false, false, true, false, Some("2.9.30")).contains(&125));
    // A full offer gets no 126th number past the daemon's bound.
    let bound = vec![7; MAX_OFFERED_VERSIONS_2_9_26];
    assert_eq!(with_chat_badge(bound.clone(), true, Some("2.9.30")), bound);
}

/// #895: a dev try-out may ask a 2.9.29 daemon built from source for the
/// lane and the badge, but only in a runtime mode other than production and
/// only with the flag set to 1. Nothing older than 2.9.29 is asked either way.
#[test]
fn the_chat_preview_lowers_the_gate_only_for_a_dev_try_out() {
    assert!(chat_lane_gate(Some("2.9.30"), false));
    assert!(!chat_lane_gate(Some("2.9.29"), false));
    assert!(chat_lane_gate(Some("2.9.29"), true));
    assert!(!chat_lane_gate(Some("2.9.28"), true));
    assert!(!chat_lane_gate(None, true));
    for (mode, flag, on) in [
        (Some("test"), Some("1"), true),
        (Some("development"), Some("1"), true),
        (Some("smoke"), Some("1"), true),
        (Some("testdrive"), Some("1"), true),
        (Some("performance"), Some("1"), true),
        (Some(" test "), Some("1"), true),
        (Some("production"), Some("1"), false),
        (Some(" production "), Some("1"), false),
        (Some("Production"), Some("1"), false),
        (Some("prod"), Some("1"), false),
        (Some("Test"), Some("1"), false),
        (None, Some("1"), false),
        (Some(""), Some("1"), false),
        (Some("test"), None, false),
        (Some("test"), Some("true"), false),
        (Some("test"), Some("0"), false),
    ] {
        // The gate itself: what enable_chat_preview sets, on a gate of the
        // test's own (the process's gate stays off for every other test).
        let gate = AtomicBool::new(false);
        assert_eq!(
            enable_chat_preview_in(&gate, mode, flag),
            on,
            "{mode:?} {flag:?}"
        );
        assert_eq!(gate.load(Ordering::Relaxed), on, "{mode:?} {flag:?}");
    }
    // The app reads exactly these two variables.
    let env = |name: &str| match name {
        "TMUX_IDE_RUNTIME_MODE" => Some("test".to_owned()),
        "TMUX_IDE_CHAT_PREVIEW" => Some("1".to_owned()),
        _ => None,
    };
    assert_eq!(
        chat_preview_inputs(env),
        (Some("test".to_owned()), Some("1".to_owned()))
    );
    let other = |name: &str| match name {
        "TMUX_IDE_RUNTIME_MODE" => Some("production".to_owned()),
        "TMUX_IDE_CHAT_PREVIEW" => Some("0".to_owned()),
        _ => Some("1".to_owned()),
    };
    assert_eq!(
        chat_preview_inputs(other),
        (Some("production".to_owned()), Some("0".to_owned()))
    );
    assert_eq!(chat_preview_inputs(|_| None), (None, None));
    // Tests never turn the process-wide preview on, so the gate is the
    // release gate here.
    assert!(!knows_chat_lane(Some("2.9.29")));
}

/// #872: a retry a person asked for says so, inside `stream`, only to a
/// daemon that knows the field (2.9.28): a released daemon refuses an
/// unknown stream field. An automatic try never carries it.
#[test]
fn a_person_s_retry_is_named_only_to_a_daemon_that_knows_it() {
    let body = |asked: bool, version: Option<&str>| {
        let body = issue_body(
            "request",
            "generation",
            &selection(),
            &[118],
            version,
            asked,
        );
        serde_json::from_str::<serde_json::Value>(&body.unwrap()).unwrap()
    };
    for knowing in ["2.9.28", "2.9.100", "2.10.0", "3.0.0"] {
        let sent = body(true, Some(knowing));
        assert_eq!(sent["stream"]["retryAskedByPerson"], true, "{knowing}");
        assert!(sent.get("retryAskedByPerson").is_none());
        assert!(
            body(false, Some(knowing))["stream"]
                .get("retryAskedByPerson")
                .is_none(),
            "{knowing}"
        );
    }
    for older in [
        Some("2.9.27"),
        Some("2.9.28-rc.1"),
        Some("2.8.99"),
        Some("bad"),
        None,
    ] {
        let sent = body(true, older);
        assert!(
            sent["stream"].get("retryAskedByPerson").is_none(),
            "{older:?}"
        );
        // Nothing else changes for an older daemon.
        assert_eq!(sent, body(false, older), "{older:?}");
    }
}

/// #975: capability 126 is offered last, only when granted, and never past
/// the 16-number bound; every terminal stream asks for it (#1004).
#[test]
fn many_pane_is_offered_last_and_every_terminal_stream_asks() {
    let base = issue_versions(true, true, true, true, Some("2.9.30"));
    assert!(!base.contains(&MANY_PANE), "never by version");
    let mut with_126 = base.clone();
    with_126.push(MANY_PANE);
    assert_eq!(with_many_pane(base.clone(), true), with_126);
    assert_eq!(with_many_pane(base.clone(), false), base);
    let full = vec![7; MAX_OFFERED_VERSIONS_2_9_26];
    assert_eq!(with_many_pane(full.clone(), true), full);
    let one_short = vec![7; MAX_OFFERED_VERSIONS_2_9_26 - 1];
    assert_eq!(
        with_many_pane(one_short, true).len(),
        MAX_OFFERED_VERSIONS_2_9_26
    );
    // The whole offer to a daemon of this release leaves room for 126.
    assert!(base.len() < MAX_OFFERED_VERSIONS_2_9_26);
    // #1004: every terminal stream asks; a surface source and a probe that
    // withholds it do not.
    assert!(asks_many_pane(true, false));
    assert!(!asks_many_pane(true, true));
    assert!(!asks_many_pane(false, false));
}

/// #975: an offer with 126 names the panes that open visible (a window's
/// panes) and no warm ones; without 126 the request is unchanged.
#[test]
fn the_issue_request_carries_many_pane_only_with_126() {
    let body = |selection: &TerminalSelection, versions: &[u32]| -> serde_json::Value {
        serde_json::from_str(
            &issue_body(
                "request",
                "generation",
                selection,
                versions,
                Some("2.9.30"),
                false,
            )
            .unwrap(),
        )
        .unwrap()
    };
    let plain = body(&selection(), &[1, 109]);
    assert!(plain["stream"].get("manyPane").is_none());
    let session = body(&selection(), &[1, 109, MANY_PANE]);
    assert_eq!(
        session["stream"]["manyPane"],
        serde_json::json!({"warm": []})
    );
    let mut window = selection();
    window.window = Some("window.one".into());
    let windowed = body(&window, &[1, 109, MANY_PANE]);
    assert_eq!(
        windowed["stream"]["manyPane"],
        serde_json::json!({"warm": [], "visible": ["pane.first", "pane.second"]})
    );
    window.visible_panes = (0..25).map(|index| format!("pane.p{index}")).collect();
    assert_eq!(
        body(&window, &[1, 109, MANY_PANE])["stream"]["manyPane"],
        serde_json::json!({"warm": []})
    );
}

/// #975 (owner, Q2: fallback for one release): 126 and `stream.manyPane` go
/// only to a daemon whose capabilities answer advertises many-pane. Any other
/// daemon, the released
/// 2.9.26 to 2.9.31 included, gets today's offer and issue body.
#[test]
fn many_pane_is_offered_and_asked_for_only_by_the_daemons_grant() {
    let answer = |capabilities: serde_json::Value| {
        serde_json::to_vec(&serde_json::json!({"status":"ok","capabilities":capabilities})).unwrap()
    };
    let advertised =
        answer(serde_json::json!({"manyPane":{"supported":true,"protocolVersion":126}}));
    let silent = answer(serde_json::json!({}));
    let base = issue_versions(true, true, true, true, Some("2.9.31"));
    let issued = |granted: bool| {
        let versions = with_many_pane(base.clone(), granted);
        let mut window = selection();
        window.window = Some("window.one".into());
        let body: serde_json::Value = serde_json::from_str(
            &issue_body(
                "request",
                "generation",
                &window,
                &versions,
                Some("2.9.31"),
                false,
            )
            .unwrap(),
        )
        .unwrap();
        (
            versions.contains(&MANY_PANE),
            body["stream"].get("manyPane").is_some(),
        )
    };
    // A daemon that does not advertise it: the request without both.
    assert_eq!(issued(advertises_many_pane(&silent)), (false, false));
    // Advertised: both the number and the selection are sent.
    assert_eq!(issued(advertises_many_pane(&advertised)), (true, true));
    // Neither many-pane nor native surfaces: the daemon is not asked.
    assert_eq!(
        super::super::native_surface_capability::capabilities_path(false, false),
        None
    );
    for capabilities in [
        serde_json::json!({"manyPane":{"supported":false,"protocolVersion":126}}),
        serde_json::json!({"manyPane":{"supported":true,"protocolVersion":125}}),
        serde_json::json!({"manyPane":null}),
    ] {
        assert!(!advertises_many_pane(&answer(capabilities)));
    }
    let mut refused = serde_json::from_slice::<serde_json::Value>(&advertised).unwrap();
    refused["status"] = "error".into();
    assert!(!advertises_many_pane(
        &serde_json::to_vec(&refused).unwrap()
    ));
    assert_eq!(MANY_PANE_CAPABILITY_PATH, "api/v2/capabilities?manyPane=1");
}
/// #1197: what the app asks and a refusal, from the examples the daemon's own
/// tests read too. A code the app does not know is a refusal like any other,
/// and stays readable for the logs (#1245).
#[test]
fn the_app_and_a_later_daemon_agree_on_a_stream() {
    use crate::from_the_future::{check_reader, contracts, message};
    let asked = message("actions", "stream asked for");
    let text = |field: &str| asked[field].as_str().unwrap().to_owned();
    let mut selection = selection();
    selection.workspace_name = "one".into();
    selection.visible_panes = vec!["pane.a".into(), "pane.b".into()];
    selection.window = Some("window.a".into());
    let (request, generation) = (text("requestId"), text("expectedDaemonInstanceId"));
    let sent = issue_body(
        &request,
        &generation,
        &selection,
        &[1, MANY_PANE],
        Some("9.0.0"),
        true,
    );
    let sent: serde_json::Value = serde_json::from_str(&sent.unwrap()).unwrap();
    assert_eq!(sent, asked);

    let origin = url::Url::parse("http://127.0.0.1:4321/").unwrap();
    let read = |answer: &serde_json::Value| {
        let bytes = answer.to_string();
        match parse(bytes.as_bytes(), &selection, &scope(), &request, &origin) {
            Err(error @ Error::StreamRefused { .. }) => Some(error),
            Err(Error::ResourceFormat) => None,
            other => panic!("{other:?}"),
        }
    };
    let refused = message("actions", "stream refused");
    let told = |code: &str| {
        let mut refused = refused.clone();
        refused["error"]["code"] = code.into();
        read(&refused).map(|error| error.to_string())
    };
    let words = |code: &str| Some(format!("Native terminal capability was refused ({code})"));
    assert_eq!(told("daemon-unavailable"), words("DaemonUnavailable"));
    assert_eq!(told("from_the_future"), words("Later(\"from_the_future\")"));
    for text in ["", "Bearer secret", "ps2_Private", &"a".repeat(65)] {
        assert_eq!(told(text), words("Later(\"unreadable\")"), "{text}");
    }
    check_reader(("actions", "stream refused"), "rust", |answer| {
        let Error::StreamRefused { retryable, .. } = read(answer)? else {
            return None;
        };
        Some(retryable)
    });
    let codes = contracts("fixtures/from-the-future/actions.json");
    for code in codes["streamRefusalCodes"].as_array().unwrap() {
        let mut refused = refused.clone();
        refused["error"]["code"] = code.clone();
        let Some(Error::StreamRefused { code: known, .. }) = read(&refused) else {
            panic!("{code}");
        };
        assert!(!matches!(known, IssueCode::Later(_)), "{code}");
    }
}
/// #1197: an opened stream, from the example the daemon's own tests read too.
/// Exact, also for a later daemon: it says which panes, with which rights.
#[test]
fn an_opened_stream_is_read_as_the_example_says() {
    use crate::from_the_future::{check_reader, message, with_values};
    let opened = ("actions", "stream opened");
    let now = message(opened.0, opened.1);
    let descriptor = &now["descriptor"];
    let text = |field: &str| descriptor[field].as_str().unwrap().to_owned();
    let mut scope = scope();
    scope.generation = text("daemonInstanceId");
    let origin = url::Url::parse("http://127.0.0.1:4111/").unwrap();
    let read = |answer: &serde_json::Value| {
        let mut selection = selection();
        selection.visible_panes = vec!["pane.a".into(), "pane.b".into()];
        let mode = &answer["descriptor"]["effectiveViewerMode"];
        selection.mode = serde_json::from_value(mode.clone()).unwrap();
        let bytes = answer.to_string();
        let request = text("requestId");
        let made = parse(bytes.as_bytes(), &selection, &scope, &request, &origin).ok()?;
        // Every field of today is read.
        Some(serde_json::json!({
            "protocolVersion": made.protocol_version,
            "webSocketUrl": made.web_socket_url,
            "subprotocol": made.subprotocol,
            "redemptionTicket": made.redemption_ticket,
            "daemonInstanceId": made.daemon_instance_id,
            "requestId": made.request_id,
            "expiresAt": made.expires_at,
            "panes": made.panes,
            "effectiveViewerMode": mode,
        }))
    };
    assert_eq!(read(&now).as_ref(), Some(descriptor));
    check_reader(opened, "rust", read);
    for answer in with_values(opened, "/descriptor/effectiveViewerMode") {
        assert_eq!(read(&answer).as_ref(), Some(&answer["descriptor"]));
    }
}
