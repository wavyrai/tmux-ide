#![allow(clippy::unwrap_used)]
use super::*;
const GEN: &str = "12d14eac-0000-4000-8000-000000000001";
const CLIENT: &str = "gpui:test";
fn id(n: u32) -> String {
    format!("12d14eac-0000-4000-8000-0000000001{n:02}")
}
fn policy() -> Policy {
    let mut p = Policy::new(
        GEN.into(),
        "workspace".into(),
        CLIENT.into(),
        vec!["pane.one".into()],
        true,
    )
    .unwrap();
    p.ready(Some(CLIENT), true).unwrap();
    p
}
fn granted(request: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({"type":"authority-receipt","requestId":request,"authority":"input","status":"granted",
        "lease":{"generation":GEN,"session":"tmux-session","clientId":CLIENT,"authority":"input","token":"12d14eac-0000-4000-8000-000000000004","revision":1},
        "snapshot":{"generation":GEN,"session":"tmux-session","revision":1,"owners":{"input":CLIENT,"focus":null,"geometry":null},"nativeGeometryYieldUntilMs":0,"clients":[]}}))
    .unwrap()
}

/// Soak, 12 Nov 2026: the daemon did not answer the one input request of a
/// new stream; the stream showed frames and took no keys.
#[test]
fn an_unanswered_input_request_is_sent_again_five_times_at_most() {
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    let mut now = 0;
    for n in 1..=5 {
        // Not before the request lapsed.
        assert!(p.expire(now + 1999).unwrap().authorities.is_empty());
        now += 2000;
        let lapsed = p.expire(now).unwrap().authorities;
        assert_eq!(lapsed.len(), 1);
        let command = p.retry_input(&lapsed, &id(n), now).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(command.as_str()).unwrap(),
            json!({"type":"authority-request","generation":GEN,"requestId":id(n),"authority":"input"})
        );
        assert!(!p.owns(Authority::Input));
    }
    now += 2000;
    let lapsed = p.expire(now).unwrap().authorities;
    assert!(p.retry_input(&lapsed, &id(6), now).unwrap().is_none());
    // A new presence change asks again and gets its own retries.
    p.presence(false, &id(7), &id(51), now).unwrap();
    now += 2000;
    p.expire(now).unwrap();
    p.presence(true, &id(8), &id(52), now).unwrap();
    now += 2000;
    let lapsed = p.expire(now).unwrap().authorities;
    assert!(p.retry_input(&lapsed, &id(9), now).unwrap().is_some());
}

/// The answer to a retried request grants input like the first would have.
#[test]
fn the_receipt_for_a_retried_request_grants_input() {
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    let lapsed = p.expire(2000).unwrap().authorities;
    p.retry_input(&lapsed, &id(1), 2000).unwrap().unwrap();
    p.accept_json(&granted(&id(1))).unwrap();
    assert!(p.owns(Authority::Input));
    // Nothing more is asked once input is held.
    let lapsed = vec![(id(1), Authority::Input)];
    assert!(p.retry_input(&lapsed, &id(2), 4000).unwrap().is_none());
}

#[test]
fn nothing_is_asked_again_in_the_background_or_for_another_authority() {
    // A lapsed release in the background.
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    p.expire(2000).unwrap();
    p.presence(false, &id(1), &id(51), 2000).unwrap();
    let lapsed = p.expire(4000).unwrap().authorities;
    assert!(lapsed.iter().any(|(_, a)| *a == Authority::Input));
    assert!(p.retry_input(&lapsed, &id(2), 4000).unwrap().is_none());
    // An input request is still under way.
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    let lapsed = vec![(id(3), Authority::Input)];
    assert!(p.retry_input(&lapsed, &id(5), 100).unwrap().is_none());
    // Only a geometry request lapsed, with no input request under way.
    p.expire(2000).unwrap();
    let lapsed = vec![(id(3), Authority::Geometry)];
    assert!(p.retry_input(&lapsed, &id(4), 2000).unwrap().is_none());
}

fn owned(request: Option<&str>, status: &str, owner: Option<&str>, revision: u32) -> Vec<u8> {
    let snapshot = json!({"generation":GEN,"session":"tmux-session","revision":revision,"owners":{"input":owner,"focus":null,"geometry":null},"nativeGeometryYieldUntilMs":0,"clients":[]});
    let event = match request {
        None => json!({"type":"authority-snapshot","snapshot":snapshot}),
        Some(id) => {
            json!({"type":"authority-receipt","requestId":id,"authority":"input","status":status,"lease":null,"snapshot":snapshot})
        }
    };
    serde_json::to_vec(&event).unwrap()
}
fn holding() -> Policy {
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    p.accept_json(&granted(&id(0))).unwrap();
    assert!(p.owns(Authority::Input));
    p
}
/// The time in `from..to` at which input is asked for again.
fn asked_at(p: &mut Policy, n: u32, from: u64, to: u64) -> Option<u64> {
    (from..to).find(|now| p.reclaim_input(&id(n), *now).unwrap().is_some())
}

/// Card #1155: the daemon takes input back while a window moves between two
/// of its sessions, refuses it until the move is confirmed, and never offers
/// it again by itself.
#[test]
fn input_taken_back_with_no_other_owner_is_asked_for_again_until_granted() {
    let mut p = holding();
    p.accept_json(&owned(None, "", None, 2)).unwrap();
    assert!(!p.owns(Authority::Input));
    let mut now = 1000;
    // Each refusal waits longer, up to 2 s, and it does not give up.
    for (n, wait) in [250, 500, 1000, 2000, 2000, 2000, 2000, 2000]
        .into_iter()
        .enumerate()
    {
        let n = n as u32 + 1;
        assert_eq!(asked_at(&mut p, n, now, now + 9000), Some(now + wait));
        now += wait;
        // Nothing more while the answer is on its way.
        assert_eq!(asked_at(&mut p, 40, now, now + 1999), None);
        p.accept_json(&owned(Some(&id(n)), "rejected", None, 2))
            .unwrap();
    }
    assert_eq!(asked_at(&mut p, 20, now, now + 9000), Some(now + 2000));
    now += 2000;
    let mut answer: serde_json::Value = serde_json::from_slice(&granted(&id(20))).unwrap();
    answer["snapshot"]["revision"] = json!(3);
    p.accept_json(&serde_json::to_vec(&answer).unwrap())
        .unwrap();
    assert!(p.owns(Authority::Input));
    assert_eq!(asked_at(&mut p, 21, now, now + 9000), None);
    // The next loss starts with the short wait again.
    p.accept_json(&owned(None, "", None, 4)).unwrap();
    assert_eq!(asked_at(&mut p, 22, now, now + 9000), Some(now + 250));
}

#[test]
fn the_first_request_of_a_stream_is_sent_again_when_it_is_refused() {
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    p.accept_json(&owned(Some(&id(0)), "rejected", None, 1))
        .unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 9000), Some(250));
}

#[test]
fn input_another_client_has_taken_is_not_asked_for() {
    // Taken straight over.
    let mut p = holding();
    p.accept_json(&owned(None, "", Some("other"), 2)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 9000), None);
    // Nor once that client lets it go.
    p.accept_json(&owned(None, "", None, 3)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 9000), None);
    // Free for a moment, then taken before it was asked for.
    let mut p = holding();
    p.accept_json(&owned(None, "", None, 2)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 200), None);
    p.accept_json(&owned(None, "", Some("other"), 3)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 200, 9000), None);
    // Refused because another client has it.
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    p.accept_json(&owned(Some(&id(0)), "rejected", Some("other"), 1))
        .unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 9000), None);
}

#[test]
fn input_given_back_or_lost_in_the_background_is_not_asked_for() {
    // The window left before the request was due.
    let mut p = holding();
    p.accept_json(&owned(None, "", None, 2)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 200), None);
    p.presence(false, &id(2), &id(51), 200).unwrap();
    p.accept_json(&owned(Some(&id(2)), "released", None, 2))
        .unwrap();
    assert_eq!(asked_at(&mut p, 1, 200, 9000), None);
    // Released on purpose with the window still in front.
    let mut p = holding();
    p.release_authority(Authority::Input, &id(1), 0).unwrap();
    p.accept_json(&owned(None, "", None, 2)).unwrap();
    p.accept_json(&owned(Some(&id(1)), "released", None, 2))
        .unwrap();
    assert_eq!(asked_at(&mut p, 2, 0, 9000), None);
}

/// The window left while a key or a request was unanswered: `presence` is
/// busy then and is called again later. Nothing may be asked in between.
#[test]
fn nothing_is_asked_while_the_window_waits_to_leave() {
    let mut p = holding();
    p.accept_json(&owned(None, "", None, 2)).unwrap();
    assert_eq!(asked_at(&mut p, 1, 0, 200), None);
    p.inputs.insert(("pane.one".into(), 1), 9000);
    assert!(matches!(
        p.presence(false, &id(2), &id(51), 200),
        Err(Error::Busy)
    ));
    assert_eq!(asked_at(&mut p, 1, 200, 8000), None);
    // Refused after the window left.
    let mut p = policy();
    p.presence(true, &id(0), &id(50), 0).unwrap();
    assert!(matches!(
        p.presence(false, &id(2), &id(51), 10),
        Err(Error::Busy)
    ));
    p.accept_json(&owned(Some(&id(0)), "rejected", None, 1))
        .unwrap();
    assert_eq!(asked_at(&mut p, 1, 10, 1900), None);
}
