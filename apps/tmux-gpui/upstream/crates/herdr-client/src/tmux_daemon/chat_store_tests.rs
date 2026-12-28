#![allow(clippy::unwrap_used)]
//! The store over frames recorded from the real daemon lane
//! (`chat-lane-recorded.json`): lane `follow` subscribed before the first
//! prompt and saw every event; lane `resume` resubscribed from seq 17; lane
//! `fresh` took the final snapshot.
use super::super::chat_wire::{SavingReason, ServerFrame, receive};
use super::*;
use serde_json::{Value, json};
use std::path::Path;

fn recorded() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../packages/contracts/src/__tests__/fixtures/chat-lane-recorded.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}
fn frames(value: &Value) -> Vec<ServerFrame> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|frame| receive(&frame.to_string()).unwrap())
        .collect()
}
fn chat_id() -> ChatId {
    ChatId::try_from("chat_recorded".to_owned()).unwrap()
}

/// What the lane does with each frame for this chat.
fn apply(store: &mut ChatStore, frame: ServerFrame) -> Result<(), Lost> {
    match frame {
        ServerFrame::Snapshot(frame) => {
            store.apply_snapshot(frame.snapshot);
            Ok(())
        }
        ServerFrame::Catchup(frame) => store.apply_catchup(frame.after_seq, frame.events),
        ServerFrame::Event(frame) => store.apply_live(frame.event),
        _ => Ok(()),
    }
}

/// The daemon's own final snapshot of the chat.
fn final_snapshot() -> ChatSnapshot {
    for frame in frames(&recorded()["fresh"]) {
        if let ServerFrame::Snapshot(frame) = frame {
            return frame.snapshot;
        }
    }
    unreachable!()
}

fn assert_matches_snapshot(store: &ChatStore, snapshot: &ChatSnapshot) {
    assert_eq!(store.seq(), Some(snapshot.seq));
    assert_eq!(store.status(), Some(&snapshot.status));
    assert_eq!(store.items(), snapshot.items.as_slice());
    assert_eq!(store.omitted_items(), snapshot.omitted_items);
    assert_eq!(store.link(), ChatLink::Live);
}

fn followed() -> ChatStore {
    let mut store = ChatStore::new(chat_id());
    for frame in frames(&recorded()["follow"]) {
        apply(&mut store, frame).unwrap();
    }
    store
}

#[test]
fn every_live_event_applied_gives_the_daemons_own_snapshot() {
    let store = followed();
    let snapshot = final_snapshot();
    assert_eq!(snapshot.seq, 33);
    assert_matches_snapshot(&store, &snapshot);
    // The streamed text was put together from its appends.
    let streamed = store.item(ItemId(3)).unwrap();
    let ChatItem::AgentText(text) = streamed else {
        panic!("{streamed:?}")
    };
    assert_eq!(text.text, "Hello world");
    assert_eq!((text.head.revision, text.head.seq), (3, 10));
    assert_eq!(store.viewers(), Some(2));
}

/// Card #894, done-when 2's store half: a viewer that resubscribes from its
/// last seq gets exactly the gap, and ends where a viewer that never left did.
#[test]
fn a_catchup_from_the_last_seq_fills_exactly_the_gap() {
    let recorded = recorded();
    let after = recorded["resume"]["afterSeq"].as_u64().unwrap();
    assert_eq!(after, 17);
    let mut store = ChatStore::new(chat_id());
    for frame in frames(&recorded["follow"]) {
        let past = matches!(&frame, ServerFrame::Event(event)
            if matches!(&event.event, LiveEvent::Logged(e) if e.seq() > after));
        if past {
            break;
        }
        apply(&mut store, frame).unwrap();
    }
    assert_eq!(store.seq(), Some(after));
    assert_eq!(store.resume_from(), Some(after));
    let version = store.version();
    store.set_link(ChatLink::Opening);
    for frame in frames(&recorded["resume"]["frames"]) {
        apply(&mut store, frame).unwrap();
    }
    assert!(store.version() > version);
    assert_matches_snapshot(&store, &final_snapshot());
}

#[test]
fn an_event_already_applied_is_not_applied_twice() {
    let mut store = followed();
    let version = store.version();
    for frame in frames(&recorded()["follow"]) {
        if matches!(frame, ServerFrame::Snapshot(_)) {
            continue;
        }
        apply(&mut store, frame).unwrap();
    }
    assert_matches_snapshot(&store, &final_snapshot());
    // Only the viewer counts changed anything.
    assert_eq!(store.version(), version + 4);
    let streamed = store.item(ItemId(3)).unwrap();
    let ChatItem::AgentText(text) = streamed else {
        panic!()
    };
    assert_eq!(text.text, "Hello world");
}

fn live(value: Value) -> LiveEvent {
    let ServerFrame::Event(frame) =
        receive(&json!({"type":"event","chatId":"chat_recorded","event":value}).to_string())
            .unwrap()
    else {
        unreachable!()
    };
    frame.event
}
fn state_event(seq: u64) -> LiveEvent {
    let status = recorded()["fresh"][1]["snapshot"]["status"].clone();
    live(json!({"seq":seq,"type":"chat.state","status":status}))
}

fn assert_lost(store: &mut ChatStore, result: Result<(), Lost>) {
    assert_eq!(result, Err(Lost));
    assert_eq!(store.seq(), None);
    assert_eq!(
        store.resume_from(),
        None,
        "a resubscribe asks for a snapshot"
    );
    assert_eq!(store.link(), ChatLink::Opening);
    // The store still shows what it had until the snapshot comes.
    assert_eq!(store.items().len(), final_snapshot().items.len());
    // Later events of the broken subscription change nothing.
    let version = store.version();
    assert_eq!(store.apply_live(state_event(35)), Ok(()));
    assert_eq!(store.version(), version);
    assert_eq!(store.seq(), None);
    // The snapshot repairs it.
    store.apply_snapshot(final_snapshot());
    assert_matches_snapshot(store, &final_snapshot());
}

#[test]
fn a_seq_gap_asks_for_a_snapshot() {
    let mut store = followed();
    let result = store.apply_live(state_event(35));
    assert_lost(&mut store, result);
    let mut store = followed();
    assert_eq!(store.apply_live(state_event(34)), Ok(()));
    assert_eq!(store.seq(), Some(34));
}

#[test]
fn a_catchup_from_another_seq_asks_for_a_snapshot() {
    for after in [32, 34] {
        let mut store = followed();
        store.set_link(ChatLink::Opening);
        let result = store.apply_catchup(after, Vec::new());
        assert_eq!(store.seq(), None, "{after}");
        assert_lost(&mut store, result);
    }
    let mut store = followed();
    assert_eq!(store.apply_catchup(33, Vec::new()), Ok(()));
    assert_eq!(store.link(), ChatLink::Live);
}

#[test]
fn a_catchup_with_a_gap_inside_asks_for_a_snapshot() {
    let mut store = followed();
    store.set_link(ChatLink::Opening);
    let LiveEvent::Logged(first) = state_event(34) else {
        unreachable!()
    };
    let LiveEvent::Logged(gap) = state_event(36) else {
        unreachable!()
    };
    let result = store.apply_catchup(33, vec![*first, *gap]);
    assert_lost(&mut store, result);
}

#[test]
fn an_append_the_store_cannot_place_asks_for_a_snapshot() {
    let append = |id: &str, revision: u64| {
        live(json!({"seq":34,"type":"item.append","id":id,"revision":revision,"text":"!"}))
    };
    // i3 is the streamed agent text at revision 3; i5 a tool; i99 unknown.
    for (id, revision) in [("i99", 1), ("i5", 4), ("i3", 3), ("i3", 5)] {
        let mut store = followed();
        let result = store.apply_live(append(id, revision));
        assert_lost(&mut store, result);
    }
    let mut store = followed();
    assert_eq!(store.apply_live(append("i3", 4)), Ok(()));
    let ChatItem::AgentText(text) = store.item(ItemId(3)).unwrap() else {
        panic!()
    };
    assert_eq!(
        (text.text.as_str(), text.head.revision, text.head.seq),
        ("Hello world!", 4, 34)
    );
}

#[test]
fn live_events_before_the_first_snapshot_change_nothing() {
    let mut store = ChatStore::new(chat_id());
    assert_eq!(store.link(), ChatLink::Opening);
    assert_eq!(store.apply_live(state_event(1)), Ok(()));
    assert_eq!((store.seq(), store.status()), (None, None));
    // Not opening and still no seq: nothing can apply in order.
    store.set_link(ChatLink::Live);
    assert_eq!(store.apply_live(state_event(1)), Err(Lost));
}

#[test]
fn a_snapshot_replaces_everything_the_store_held() {
    let mut store = followed();
    let ServerFrame::Snapshot(first) = frames(&recorded()["follow"]).remove(1) else {
        panic!()
    };
    let mut older = first.snapshot;
    older.omitted_items = 7;
    store.apply_snapshot(older.clone());
    assert_eq!(store.items(), older.items.as_slice());
    assert_eq!(store.seq(), Some(older.seq));
    assert_eq!(store.omitted_items(), 7);
}

#[test]
fn pending_permissions_follow_the_chat() {
    let mut store = ChatStore::new(chat_id());
    let mut pending_at = Vec::new();
    for frame in frames(&recorded()["follow"]) {
        apply(&mut store, frame).unwrap();
        let keys: Vec<u64> = store.pending_permissions().map(|p| p.key.0).collect();
        pending_at.push((store.seq(), keys));
    }
    let waiting: Vec<Option<u64>> = pending_at
        .iter()
        .filter(|(_, keys)| keys == &[1])
        .map(|(seq, _)| *seq)
        .collect();
    assert_eq!(waiting.first(), Some(&Some(20)));
    assert_eq!(waiting.last(), Some(&Some(21)));
    assert_eq!(store.pending_permissions().count(), 0);
}

fn text_item(id: u64, bytes: usize) -> ChatItem {
    serde_json::from_value(json!({"id":format!("i{id}"),"revision":1,"seq":id,"turn":1,
        "type":"agent_text","text":"x".repeat(bytes)}))
    .unwrap()
}

/// 32 MiB of text at most; the oldest items go first and are counted, and an
/// item that went stays gone.
#[test]
fn the_store_keeps_at_most_its_bound() {
    let mut store = followed();
    let items = store.items().len() as u64;
    let seq = store.seq().unwrap();
    let chunk = 4 << 20;
    for n in 0..9 {
        let event = LiveEvent::Logged(Box::new(LoggedEvent::Upsert {
            seq: seq + 1 + n,
            item: text_item(100 + n, chunk),
        }));
        assert_eq!(store.apply_live(event), Ok(()));
    }
    let kept: usize = store.items().iter().map(ChatItem::weight).sum();
    assert!(kept <= MAX_STORE_BYTES, "{kept}");
    assert!(kept > MAX_STORE_BYTES - chunk - 64, "{kept}");
    assert_eq!(
        store.items().len() as u64 + store.omitted_items(),
        items + 9
    );
    assert_eq!(store.items().last().unwrap().id(), ItemId(108));
    let first = store.items()[0].id();
    assert!(first > ItemId(100), "{first:?}");
    // An update to an item the store dropped does not bring it back.
    let event = LiveEvent::Logged(Box::new(LoggedEvent::Upsert {
        seq: seq + 10,
        item: text_item(3, 10),
    }));
    assert_eq!(store.apply_live(event), Ok(()));
    assert!(store.item(ItemId(3)).is_none());
    assert_eq!(store.items()[0].id(), first);
    // One item larger than the bound is still shown.
    let mut store = ChatStore::new(chat_id());
    store.apply_snapshot(ChatSnapshot {
        items: vec![text_item(1, MAX_STORE_BYTES + 1)],
        ..final_snapshot()
    });
    assert_eq!(store.items().len(), 1);
}

#[test]
fn a_snapshots_items_are_kept_in_id_order() {
    let mut store = ChatStore::new(chat_id());
    let mut snapshot = final_snapshot();
    snapshot.items.reverse();
    store.apply_snapshot(snapshot);
    assert_matches_snapshot(&store, &final_snapshot());
}

/// The daemon says it again after each subscribe while it is still so, so a
/// store that waits for one forgets it.
#[test]
fn a_saving_problem_stays_until_the_daemon_or_the_link_ends_it() {
    let problem = SavingProblem {
        reason: SavingReason::DiskFull,
        folder: None,
    };
    let mut store = followed();
    let version = store.version();
    assert!(store.set_saving(Some(problem.clone())));
    assert!(store.version() > version, "the view reads it again");
    let version = store.version();
    assert!(!store.set_saving(Some(problem.clone())));
    assert_eq!(store.version(), version);
    store.apply_snapshot(final_snapshot());
    assert_eq!(store.saving_problem(), Some(&problem));
    for link in [ChatLink::Opening, ChatLink::Away] {
        store.set_link(link);
        assert_eq!(store.saving_problem(), None, "{link:?}");
        assert!(!store.set_saving(Some(problem.clone())), "{link:?}");
        store.set_link(ChatLink::Live);
        assert_eq!(store.saving_problem(), None);
        assert!(store.set_saving(Some(problem.clone())));
    }
    assert!(store.set_saving(None));
    assert_eq!(store.saving_problem(), None);
}
