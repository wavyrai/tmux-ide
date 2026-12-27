//! Card #896 keeps #885 and #887's guarantees for chats: one chat's change
//! of state draws Home's table and the sidebar once and no other chip, and a
//! publication that changes nothing replays both.
use super::*;
use crate::tmux_snapshot::agent_spinner;

struct Host {
    snapshot: Entity<SnapshotView>,
    content: AnyView,
}
impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.content.clone())
    }
}

/// Home in a window with its spinner overlay, as the app mounts it. With
/// `probes` the painted words are recorded; a recording is a global's
/// change, which draws every view again, so a count of renders goes
/// without.
fn mounted(
    cx: &mut TestAppContext,
    state: browser::State,
    probes: bool,
) -> (Entity<SnapshotView>, &mut VisualTestContext) {
    let (sender, receiver) = mpsc::sync_channel(256);
    std::mem::forget(receiver);
    if probes {
        cx.update(|cx| cx.set_global(TextProbes::default()));
    }
    let (host, cx) = cx.add_window_view(|window, cx| {
        let snapshot = cx.new(|cx| {
            let mut view = fixture_view(window, cx, sender, 7, state);
            view.frame = None;
            view.painted_frame = None;
            view.browser_state.frame = None;
            view.browser_state.selected_pane = None;
            view.browser_state.regions.clear();
            view
        });
        let content = agent_spinner::window_root(snapshot.clone(), window, cx).into();
        Host { snapshot, content }
    });
    cx.simulate_resize(size(px(1400.), px(900.)));
    let snapshot = host.read_with(cx, |host, _| host.snapshot.clone());
    settle(cx);
    (snapshot, cx)
}

/// Draws until nothing is owed: the rows' window measured, the paints
/// stored for replay.
fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        cx.update(|window, cx| window.simulate_next_frame(cx));
        cx.run_until_parked();
    }
    cx.update(|window, cx| window.draw(cx).clear(cx));
}

/// A publication: the view takes `rows` as a new roster, at the next
/// revision as the projection publishes it, then the window draws. Returns
/// the words painted, when they are recorded.
fn publish(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    rows: Vec<serde_json::Value>,
) -> BTreeMap<String, String> {
    republish(view, cx, rows, 1)
}
/// The same, `step` revisions on: 0 is the roster published again.
fn republish(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    rows: Vec<serde_json::Value>,
    step: u64,
) -> BTreeMap<String, String> {
    let probes = cx.update(|_, cx| cx.has_global::<TextProbes>());
    if probes {
        cx.update(|_, cx| cx.global_mut::<TextProbes>().0.clear());
    }
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let revision = view.browser_state.home_agents.as_ref().unwrap().revision;
            let mut roster = roster(rows);
            roster.revision = revision + step;
            view.browser_state.home_agents = Some(roster);
            cx.notify();
        });
        window.draw(cx).clear(cx);
    });
    match probes {
        true => cx.update(|_, cx| cx.global::<TextProbes>().0.clone()),
        false => BTreeMap::new(),
    }
}

fn renders(cx: &mut VisualTestContext) -> (usize, usize) {
    let sidebar = cx.update(|_, cx| crate::tmux_snapshot::browser_ui::sidebar_view::renders(cx));
    (crate::tmux_snapshot::home::fleet_view::renders(), sidebar)
}

/// Bravo's working chat starts waiting on a permission, then finishes.
fn steps() -> [(
    &'static str,
    Vec<serde_json::Value>,
    (&'static str, &'static str),
); 2] {
    let mut blocked = home_rows();
    blocked[1]["status"] = "BLOCKED".into();
    blocked[1]["attention"] = true.into();
    blocked[1]["chat"]["statusText"] = "Run cargo test".into();
    let mut done = home_rows();
    done[1]["status"] = "DONE".into();
    [
        (
            "blocked",
            blocked,
            ("fleet-session-asks-0-1", "· Needs input: Run cargo test"),
        ),
        ("done", done, ("fleet-session-state-0-1", "· Done")),
    ]
}

/// A chip's id, size and place.
type Chip = (String, Option<Size<Pixels>>, Option<Point<Pixels>>);
/// The chips, but bravo's chat's: where each is drawn, and its size. The
/// agent beside the chat on bravo's row moves with the chat's words, and
/// gets wider when a permission gives it room (#1028): only that it is
/// drawn is kept.
fn other_chips(cx: &mut VisualTestContext) -> Vec<Chip> {
    ["0-0", "0-1-1", "0-2", "0-2-1", "0-3"]
        .into_iter()
        .map(|chip| {
            let id = format!("fleet-session-agent-{chip}");
            let at = bounds(cx, id.clone());
            let kept = at.filter(|_| chip != "0-1-1");
            assert!(at.is_some(), "{id} is not drawn");
            (id, kept.map(|b| b.size), kept.map(|b| b.origin))
        })
        .collect()
}

/// Each change of a chat's state draws Home's table and the sidebar once,
/// and leaves every other chip where it was. A publication that changes
/// nothing replays both; one at a new revision with the same rows replays
/// the table. (The sidebar's agent rows carry the revision in their click
/// targets, so a new revision draws the sidebar, chat or not.)
#[gpui::test]
fn one_chats_change_draws_each_view_once(cx: &mut TestAppContext) {
    let (view, cx) = mounted(cx, home(home_rows()), false);
    publish(&view, cx, home_rows());
    settle(cx);
    let replays = |view: &Entity<SnapshotView>, cx: &mut VisualTestContext, rows: &[_], what| {
        // The frame after a drawn one stores its paint (as the table's own
        // tests allow); from then on nothing renders.
        republish(view, cx, rows.to_vec(), 0);
        let start = renders(cx);
        for _ in 0..3 {
            republish(view, cx, rows.to_vec(), 0);
        }
        assert_eq!(renders(cx), start, "{what}: nothing changed, both replay");
        for _ in 0..3 {
            publish(view, cx, rows.to_vec());
        }
        assert_eq!(
            renders(cx).0,
            start.0,
            "{what}: a new revision replays the table"
        );
        settle(cx);
    };
    replays(&view, cx, &home_rows(), "the first roster");
    for (step, rows, _) in steps() {
        let (start, chips) = (renders(cx), other_chips(cx));
        publish(&view, cx, rows.clone());
        let (table, sidebar) = renders(cx);
        assert_eq!(table, start.0 + 1, "{step}: the table draws once");
        assert_eq!(sidebar, start.1 + 1, "{step}: the sidebar draws once");
        assert_eq!(other_chips(cx), chips, "{step}: another chip moved");
        settle(cx);
        replays(&view, cx, &rows, step);
    }
}

/// Each change of a chat's state reaches its chip, and every other chip
/// reads as it did.
#[gpui::test]
fn one_chats_change_leaves_every_other_chips_words(cx: &mut TestAppContext) {
    let (view, cx) = mounted(cx, home(home_rows()), true);
    let mut shown = publish(&view, cx, home_rows());
    let others = |probes: &BTreeMap<String, String>| -> BTreeMap<String, String> {
        probes
            .iter()
            .filter(|(key, _)| key.starts_with("fleet-session-") && !key.ends_with("-0-1"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };
    assert!(others(&shown).len() >= 5, "{shown:#?}");
    for (step, rows, (key, words)) in steps() {
        let probes = publish(&view, cx, rows);
        assert_eq!(says(&probes, key), words, "{step}");
        assert_eq!(
            others(&probes),
            others(&shown),
            "{step}: another chip changed"
        );
        shown = probes;
    }
}

/// A chat flag or its words alone move Home's key and the sidebar's: their
/// paints are kept under keys that read every row's chat.
#[gpui::test]
fn a_chats_facts_move_the_tables_key_and_the_sidebars(cx: &mut TestAppContext) {
    let (view, cx) = mounted(cx, home(home_rows()), false);
    let keys = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| {
            let view = view.read(cx);
            (
                view.home_fleet_key(false, window, cx),
                view.sidebar_key(window, cx),
            )
        })
    };
    type Change = (&'static str, Box<dyn Fn(&mut Row)>);
    let mut changes: Vec<Change> = vec![
        ("a terminal agent", Box::new(|row| row.chat = None)),
        (
            "other words",
            Box::new(|row| {
                row.chat = Some(browser::home_agents::Chat {
                    status_text: Some("Run cargo test".into()),
                })
            }),
        ),
    ];
    for (name, change) in changes.drain(..) {
        let before = keys(cx);
        cx.update(|_, cx| {
            view.update(cx, |view, _| {
                let roster = view.browser_state.home_agents.as_mut().unwrap();
                change(&mut roster.rows[0]);
            })
        });
        let after = keys(cx);
        assert_ne!(after.0, before.0, "{name}: the table's key");
        assert_ne!(after.1, before.1, "{name}: the sidebar's key");
    }
}

/// A pane the window learns is a chat, with nothing else about its row
/// changed, moves the sidebar's key: its row now says so.
#[gpui::test]
fn a_pane_becoming_a_chat_moves_the_sidebars_key(cx: &mut TestAppContext) {
    let mut state = open_session();
    // The terminal agent's pane, named by its agent: only its words change.
    state.panes[1].display_name_source = Some(browser::NameSource::Process);
    let (view, cx, _) = open(cx, state);
    let key =
        |cx: &mut VisualTestContext| cx.update(|window, cx| view.read(cx).sidebar_key(window, cx));
    let label = |cx: &mut VisualTestContext| {
        cx.update(|_, cx| {
            let rows = sidebar::rows(&view.read(cx).browser_state);
            let row = &rows[pane_row_of(&rows, "pane-term")];
            (row.label.clone(), row.words.clone())
        })
    };
    let (before, shown) = (key(cx), label(cx));
    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.browser_state.chat_panes.insert(
                "pane-term".into(),
                ChatBadge {
                    chat_id: ChatId::try_from("chat_window0002".to_owned()).unwrap(),
                    harness: ChatHarness::ClaudeCode,
                },
            )
        })
    });
    let now = label(cx);
    assert_eq!(now.0, shown.0, "only the words");
    assert_ne!(now.1, shown.1);
    assert_ne!(key(cx), before);
}
