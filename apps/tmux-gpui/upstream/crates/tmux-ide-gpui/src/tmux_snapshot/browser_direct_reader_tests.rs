//! A seed that replaces every row under a reader: the full history read after
//! a flood, or a reseed. The same row stays on top.
use super::*;
use herdr_client::tmux_delivery::{DeferredHistory, History, PartialHistory};
use herdr_client::tmux_history::AnchorOperation;

/// Rows `from..to` of a pane's output, new row objects each time, as a seed
/// brings them: the last two are the screen, the first `unloaded` not held.
fn output(from: usize, to: usize, unloaded: usize) -> Arc<Snapshot> {
    let row = |n: usize| {
        let cells: Vec<_> = format!("{n:03}")
            .chars()
            .map(|c| json!([1, c.to_string(), 1, 0, 0, 0]))
            .collect();
        json!([0, cells])
    };
    let rows = |range: std::ops::Range<usize>| -> Vec<Arc<Row>> {
        range
            .map(|n| {
                let value = json!({"v":1,"k":"terminal-semantic-compact","f":"s","r":0,"s":[3,1,[row(n)],[],[0,0,0,"block",0],[0,0,0,0,0,0,1,0,null,null,0],[],["authoritative-stream","observed-from-start"]]});
                let Update::Seed { snapshot, .. } =
                    decode_compact(&serde_json::to_vec(&value).unwrap()).unwrap()
                else {
                    panic!("seed")
                };
                snapshot.grid[0].clone()
            })
            .collect()
    };
    let mut s = Snapshot::clone(&snapshot());
    s.grid = rows(to - 2..to);
    let loaded = rows(from + unloaded..to - 2).into();
    s.history = if unloaded == 0 {
        History::from(rows(from..to - 2))
    } else {
        History::Partial(PartialHistory {
            unloaded: DeferredHistory {
                rows: unloaded,
                digest: "0".repeat(16),
            },
            loaded,
        })
    };
    Arc::new(s)
}
/// `output` as a patch or a load leaves it: rows `old` has too are the same.
fn after(old: &Snapshot, from: usize, to: usize, unloaded: usize) -> Arc<Snapshot> {
    let mut known = old.history.materialized().unwrap().to_vec();
    known.extend(old.grid.iter().cloned());
    let keep = |row: &Arc<Row>| {
        let same = known.iter().find(|k| text(k) == text(row));
        same.unwrap_or(row).clone()
    };
    let mut s = Snapshot::clone(&output(from, to, unloaded));
    s.grid = s.grid.iter().map(keep).collect();
    let rows: Vec<_> = s.history.materialized().unwrap().iter().map(keep).collect();
    match &mut s.history {
        History::Partial(partial) => partial.loaded = rows.into(),
        history => *history = History::from(rows),
    }
    Arc::new(s)
}
fn text(row: &Row) -> String {
    row.cells().map(|cell| cell.grapheme.to_string()).collect()
}
struct Reader {
    p: NativePresentation,
    s: browser::State,
}
impl Reader {
    /// Rows 100..120 are held after a skip; the reader is at `lines` up.
    fn scrolled(lines: i16) -> Self {
        let mut reader = Self {
            p: NativePresentation::new("scope", "workspace"),
            s: state(),
        };
        reader.shows(output(100, 120, 0), 1, 0);
        reader.p.scroll(Scroll::Wheel(lines));
        reader
    }
    fn shows(&mut self, snapshot: Arc<Snapshot>, revision: u64, now: u64) {
        self.p
            .apply(
                &mut self.s,
                &window(snapshot, revision, "one"),
                true,
                true,
                4,
                now,
            )
            .unwrap();
    }
    fn top(&self) -> String {
        text(&self.p.viewport.view().unwrap().grid[0])
    }
    fn capture(&mut self) -> AnchorAction {
        let action = self.p.take_history_action().unwrap();
        assert!(matches!(action.operation, AnchorOperation::Capture { .. }));
        action
    }
    fn captured(&mut self, action: &AnchorAction, now: u64) {
        assert!(self.p.complete_history(
            &action.ticket,
            Some(AnchorResult::Captured {
                token: HISTORY_TOKEN.into()
            }),
            now
        ));
    }
    fn resolve(&mut self) -> AnchorAction {
        let action = self.p.take_history_action().unwrap();
        assert!(matches!(
            &action.operation,
            AnchorOperation::Resolve { token } if token == HISTORY_TOKEN
        ));
        action
    }
    fn resolved(&mut self, action: &AnchorAction, revision: u64, history_index: usize, now: u64) {
        let mut proof = action.proof.clone();
        proof.revision = revision;
        proof.state_hash = format!("{revision:016x}");
        assert!(self.p.complete_history(
            &action.ticket,
            Some(AnchorResult::Resolved {
                proof,
                history_index
            }),
            now
        ));
    }
}

#[test]
fn a_scrolled_up_reader_keeps_the_same_row_on_top_when_history_arrives() {
    let mut r = Reader::scrolled(8);
    assert_eq!(r.top(), "110");
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(100, 120, 0), 1, 2);
    let selection = r.s.selection_identity.clone();
    assert!(selection.is_some());
    // The full read: 100 more rows above, every row object new.
    r.shows(output(0, 120, 0), 2, 3);
    assert_eq!(r.top(), "110");
    assert_eq!(r.s.selection_identity, selection);
    assert_eq!(r.s.status, "Connected");
    assert!(!r.s.input_ready);
    let resolve = r.resolve();
    r.resolved(&resolve, 2, 110, 4);
    r.shows(output(0, 120, 0), 2, 5);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 8));
    assert_eq!(r.p.history_token(), Some(HISTORY_TOKEN));
    // The rows above it are there to scroll to.
    r.p.scroll(Scroll::Home);
    assert_eq!(r.top(), "000");
}
#[test]
fn history_that_arrives_before_the_scroll_has_its_token_keeps_the_row_too() {
    let mut r = Reader::scrolled(8);
    // The seed comes before the capture was even sent.
    r.shows(output(0, 122, 0), 2, 1);
    assert_eq!(r.top(), "110");
    let capture = r.capture();
    assert_eq!(capture.proof.revision, 1);
    r.captured(&capture, 2);
    let resolve = r.resolve();
    r.resolved(&resolve, 2, 110, 3);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 10));
}
#[test]
fn scrolling_while_the_place_is_asked_moves_through_the_rows_on_screen() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 2, 2);
    r.shows(output(0, 124, 0), 3, 3);
    let old = r.resolve();
    r.p.scroll(Scroll::Wheel(2));
    assert_eq!(r.top(), "108");
    // Named by the rows on screen, not by the newest ones.
    let capture = r.capture();
    assert_eq!(capture.proof.revision, 1);
    assert!(matches!(
        capture.operation,
        AnchorOperation::Capture { history_index: 8 }
    ));
    assert!(!r.p.complete_history(&old.ticket, Some(AnchorResult::Lost), 4));
    assert_eq!(r.top(), "108");
    // Down to the bottom is the live screen, with nothing left to ask.
    r.p.scroll(Scroll::Wheel(-10));
    assert!(!r.p.viewport.held());
    r.shows(output(0, 124, 0), 3, 5);
    assert_eq!(r.top(), "122");
    assert!(r.s.input_ready);
    assert!(r.p.take_history_action().is_none());
}
#[test]
fn a_place_resolved_at_a_revision_never_shown_is_asked_again() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 5, 1000);
    let first = r.resolve();
    r.resolved(&first, 6, 110, 1010);
    // Output goes on: this client gets revision 7, never 6.
    r.shows(output(0, 124, 0), 7, 1020);
    assert_eq!(r.top(), "110");
    assert!(r.p.take_history_action().is_none(), "at most every 100 ms");
    r.p.tick_history(1100);
    let second = r.resolve();
    r.resolved(&second, 7, 110, 1110);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 12));
}
#[test]
fn rows_replaced_again_before_the_answer_are_asked_again() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 2, 2);
    let first = r.resolve();
    r.shows(output(0, 124, 0), 3, 3);
    r.resolved(&first, 2, 110, 4);
    assert_eq!(r.top(), "110");
    let second = r.resolve();
    r.resolved(&second, 3, 110, 5);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 12));
}
#[test]
fn a_row_the_seed_did_not_carry_is_loaded_before_the_view_moves() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    // Output went on, and the seed holds its newest rows only: the reader is
    // not near the oldest of them, so nothing else asks for more.
    let seed = output(0, 142, 115);
    r.shows(seed.clone(), 2, 2);
    let resolve = r.resolve();
    r.resolved(&resolve, 2, 110, 3);
    assert_eq!(r.top(), "110");
    assert!(r.p.history_wanted());
    // Older rows come at the same revision, on a slow link: the wait goes on.
    let more = after(&seed, 0, 142, 114);
    r.shows(more.clone(), 2, 2900);
    assert!(r.p.history_wanted());
    r.shows(after(&more, 0, 142, 60), 2, 5800);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 30));
    assert!(!r.p.viewport.held());
}
#[test]
fn a_place_that_is_gone_or_never_answered_goes_to_the_live_screen() {
    for case in [
        "lost",
        "failed",
        "silent",
        "capture silent",
        "resized",
        "alternate",
    ] {
        let mut r = Reader::scrolled(8);
        let capture = r.capture();
        if case != "capture silent" {
            r.captured(&capture, 1);
        }
        r.shows(output(0, 122, 0), 2, 10);
        assert_eq!(r.top(), "110", "{case}");
        let action = if case == "capture silent" {
            capture
        } else {
            r.resolve()
        };
        let mut next = Snapshot::clone(&output(0, 122, 0));
        let mut revision = 2;
        match case {
            "lost" => {
                r.p.complete_history(&action.ticket, Some(AnchorResult::Lost), 11);
            }
            "failed" => r.p.fail_history(&action.ticket, 11),
            "alternate" => {
                next.modes.alternate_screen = true;
                revision = 3;
            }
            "resized" => {
                // One row less on screen, one more in the history.
                next.grid.remove(0);
                next.rows = 1;
                r.p.viewport.update_holding(
                    r.p.viewport.scope().unwrap().clone(),
                    Arc::new(next.clone()),
                );
                assert!(!r.p.viewport.held());
                assert_eq!(r.p.history_offset(), 0);
                continue;
            }
            _ => {
                assert!(!r.p.tick_history(3009));
                assert_eq!(r.top(), "110", "{case}");
                assert!(r.p.tick_history(3010));
            }
        }
        r.shows(Arc::new(next), revision, 3011);
        assert_eq!(r.top(), "120", "{case}");
        assert!(r.s.input_ready, "{case}");
        assert!(r.p.history_token().is_none(), "{case}");
    }
}
/// A patch that trims the reader's row away is not a replaced history.
#[test]
fn a_trimmed_row_is_gone_at_once() {
    let mut r = Reader::scrolled(16);
    assert_eq!(r.top(), "102");
    let capture = r.capture();
    r.captured(&capture, 1);
    let before = r.p.viewport.live().unwrap().clone();
    let mut next = Snapshot::clone(&before);
    let rows = before.history.materialized().unwrap().to_vec();
    next.history = History::from(rows[5..].to_vec());
    r.shows(Arc::new(next), 2, 2);
    assert_eq!(r.top(), "118");
    assert!(r.p.take_history_action().is_none());
}
/// A pane that prints while each answer names a revision this client never got.
#[test]
fn asking_again_and_again_ends_three_seconds_after_the_first_ask() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    let first = 1000;
    let (mut asks, mut last) = (0, 0);
    for step in 0..80_usize {
        let now = first + 50 * step as u64;
        let revision = 2 * step as u64 + 3;
        // Fewer rows left to load is no progress: the reader waits for none.
        r.shows(output(0, 122, 90 - step), revision, now);
        if !r.p.viewport.held() {
            break;
        }
        last = now;
        assert_eq!(r.top(), "110");
        if let Some(ask) = r.p.take_history_action() {
            asks += 1;
            r.resolved(&ask, revision - 1, 110, now);
        }
    }
    assert_eq!(last, first + 2950);
    assert!((10..=30).contains(&asks), "{asks}");
    assert!(r.p.history_token().is_none());
    assert_eq!(r.p.history_offset(), 0);
}
/// Over a slow link a pane that prints publishes many frames before the answer.
#[test]
fn an_answer_many_frames_late_still_finds_the_row() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 2, 1000);
    let ask = r.resolve();
    // Patches: each adds a line and keeps the rows before it.
    let mut now = Snapshot::clone(r.p.viewport.live().unwrap());
    for step in 1..=100_u64 {
        let mut rows = now.history.materialized().unwrap().to_vec();
        rows.push(now.grid.remove(0));
        now.grid
            .push(output(0, 122 + step as usize, 0).grid[1].clone());
        now.history = History::from(rows);
        r.shows(Arc::new(now.clone()), 2 + step, 1000 + 10 * step);
    }
    assert!(r.p.take_history_action().is_none(), "asked once");
    r.resolved(&ask, 3, 110, 2001);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 110));
    assert!(!r.p.viewport.held());
}
/// A new scroll is a new place with its own time.
#[test]
fn a_scroll_while_the_place_is_asked_starts_the_time_again() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 2, 1000);
    r.resolve();
    r.p.scroll(Scroll::Wheel(2));
    let capture = r.capture();
    r.captured(&capture, 3500);
    let ask = r.resolve();
    assert!(!r.p.tick_history(4500));
    r.resolved(&ask, 2, 108, 4600);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("108", 12));
}
#[test]
fn rows_replaced_before_every_answer_end_in_time_too() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    r.shows(output(0, 122, 0), 2, 1000);
    for step in 1..=40_u64 {
        let Some(ask) = r.p.take_history_action() else {
            break;
        };
        let now = 1000 + 100 * step;
        r.shows(output(0, 122, 0), 2 + step, now);
        if r.p.viewport.held() {
            assert!(now < 4000, "{now}");
            r.resolved(&ask, 1 + step, 110, now);
        }
    }
    assert!(!r.p.viewport.held());
    assert_eq!(r.p.history_offset(), 0);
}
/// Output goes on while the row is loaded, so the frame it was resolved in
/// never gets it.
#[test]
fn a_row_loaded_at_a_later_revision_is_found_by_asking_again() {
    let mut r = Reader::scrolled(8);
    let capture = r.capture();
    r.captured(&capture, 1);
    let seed = output(0, 142, 115);
    r.shows(seed.clone(), 2, 0);
    let ask = r.resolve();
    r.resolved(&ask, 2, 110, 10);
    assert!(r.p.history_wanted());
    // Rows come late in the first three seconds, for a newer revision.
    let more = after(&seed, 0, 143, 114);
    r.shows(more.clone(), 3, 2900);
    let ask = r.resolve();
    assert!(r.p.history_wanted(), "also while it is asked again");
    r.resolved(&ask, 3, 110, 2910);
    r.shows(after(&more, 0, 144, 60), 4, 5800);
    let ask = r.resolve();
    r.resolved(&ask, 4, 110, 5810);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("110", 32));
}
/// Each line a full history takes drops its oldest row, which is one that was
/// not loaded: fewer rows are left to load, but none came. Nor does one come
/// with a seed, which replaces the rows.
#[test]
fn a_row_that_never_loads_ends_in_time_while_a_full_history_drops_rows() {
    for seeds in [false, true] {
        let mut r = Reader::scrolled(8);
        let capture = r.capture();
        r.captured(&capture, 1);
        let first = 1000;
        let mut shown = output(0, 142, 115);
        let mut last = 0;
        for step in 0..60_usize {
            let now = first + 100 * step as u64;
            let revision = 2 + step as u64;
            shown = if seeds {
                output(step, 142 + step, 115 - step)
            } else {
                after(&shown, step, 142 + step, 115 - step)
            };
            r.shows(shown.clone(), revision, now);
            if !r.p.viewport.held() {
                break;
            }
            last = now;
            if let Some(ask) = r.p.take_history_action() {
                r.resolved(&ask, revision, 110 - step, now);
                assert!(r.p.history_wanted());
            }
        }
        assert_eq!(last, first + 2900);
        assert!(r.p.history_token().is_none());
        assert_eq!(r.p.history_offset(), 0);
    }
}
/// The app keeps the newest place waiting while an older request runs (#1000).
#[test]
fn history_that_arrives_while_the_newest_place_waits_keeps_the_row() {
    let mut r = Reader::scrolled(5);
    let running = r.capture();
    r.p.scroll(Scroll::Wheel(3));
    let waiting = r.capture();
    assert_eq!(r.top(), "110");
    r.shows(output(50, 120, 0), 2, 1);
    assert_eq!(r.top(), "110");
    // The running request's answer is about an older place, or it failed.
    r.p.fail_history(&running.ticket, 2);
    assert_eq!(r.top(), "110");
    r.captured(&waiting, 3);
    let resolve = r.resolve();
    r.resolved(&resolve, 2, 60, 4);
    r.shows(output(50, 120, 0), 2, 5);
    assert_eq!(r.top(), "110");
    assert!(r.p.history_offset() > 0);
}
#[test]
fn a_place_that_waited_does_not_bring_back_a_reader_who_went_live() {
    let mut r = Reader::scrolled(8);
    let waiting = r.capture();
    r.p.scroll(Scroll::End);
    assert!(!r.p.complete_history(
        &waiting.ticket,
        Some(AnchorResult::Captured {
            token: HISTORY_TOKEN.into()
        }),
        1
    ));
    assert!(r.p.history_token().is_none());
    r.shows(output(50, 120, 0), 2, 2);
    assert_eq!((r.top().as_str(), r.p.history_offset()), ("118", 0));
}
