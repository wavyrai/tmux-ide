//! A pane row's menu: its … button and a right-click open the pane's menu,
//! as a right-click on the pane's title does (#746).
use super::*;

fn menu_view(
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
    sender: mpsc::SyncSender<browser::Command>,
) -> SnapshotView {
    let mut view = make_view(window, cx, sender);
    view.browser_state.request = 7;
    view.browser_state.selected_pane = Some("pane-a".into());
    view.browser_state.pane_actions = Some(browser::PaneActions {
        id: "pane-a".into(),
        token: "token".into(),
        zoomed: false,
    });
    view
}

#[gpui::test]
fn right_click_and_the_more_button_open_the_panes_menu(cx: &mut TestAppContext) {
    for right_click in [true, false] {
        let (sender, receiver) = mpsc::sync_channel(64);
        let (view, cx) = cx.add_window_view(|window, cx| menu_view(window, cx, sender));
        cx.simulate_resize(size(px(640.), px(400.)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        receiver.try_iter().for_each(drop);
        let row = cx.debug_bounds("tmux-sidebar-pane:pane-a").unwrap();
        if right_click {
            cx.simulate_mouse_down(row.center(), MouseButton::Right, Modifiers::default());
        } else {
            let more = cx.debug_bounds("tmux-sidebar-pane-menu-1").unwrap();
            assert!(more.left() >= row.left() && more.right() <= row.right());
            cx.simulate_mouse_down(more.center(), MouseButton::Left, Modifiers::default());
        }
        assert!(
            view.read_with(cx, |v, _| v.picker.is_some()),
            "the pane menu (right_click: {right_click})"
        );
        assert!(
            receiver.try_recv().is_err(),
            "opening the menu sends nothing"
        );
        cx.simulate_keystrokes("enter");
        assert!(
            view.read_with(cx, |v, _| v.pane_actions.is_some()),
            "the menu acts on the selected pane"
        );
    }
}

#[gpui::test]
fn a_menu_for_another_pane_selects_it_first(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.panes.push(choice("pane-b", "Shell"));
        view
    });
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    let row = cx.debug_bounds("tmux-sidebar-pane:pane-b").unwrap();
    cx.simulate_mouse_down(row.center(), MouseButton::Right, Modifiers::default());
    assert!(
        matches!(receiver.try_recv().unwrap(), browser::Command::Pane { request: 8, id } if id == "pane-b")
    );
    assert!(
        view.read_with(cx, |v, _| v.picker.is_none()),
        "not before the pane is selected"
    );
}

/// Working shows only its glyph and an idle agent nothing; needs input is the
/// one full pill (#746).
#[gpui::test]
fn only_needs_input_wears_the_pill(cx: &mut TestAppContext) {
    for (status, attention, glyph, pill) in [
        ("WORKING", false, true, false),
        ("IDLE", false, false, false),
        ("DONE", false, true, false),
        ("IDLE", true, false, true),
    ] {
        let (sender, _receiver) = mpsc::sync_channel(64);
        let (_view, cx) = cx.add_window_view(|window, cx| {
            let mut view = make_view(window, cx, sender);
            view.browser_state.workspace_agents = Some(
                serde_json::from_value(serde_json::json!({"sessionId":"session-a","revision":1,
                    "phase":"live","rows":[{"key":"agent","sessionId":"session-a","paneId":"pane-a",
                    "name":"Claude","sessionLabel":"x","harness":"claude-code","status":status,
                    "attention":attention,"available":true}],"observedSessions":1,
                    "totalSessions":1,"truncatedSessions":0,"truncatedRows":0,"note":null}))
                .unwrap(),
            );
            view
        });
        cx.simulate_resize(size(px(640.), px(400.)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        assert_eq!(cx.debug_bounds("agent-glyph").is_some(), glyph, "{status}");
        assert_eq!(cx.debug_bounds("agent-badge").is_some(), pill, "{status}");
        // Words and a dot, with no pill round them (#1028).
        assert!(cx.debug_bounds("attention-pill").is_none(), "{status}");
    }
}

/// A window's name and its pane's are often the same word. The pane starts a
/// step further in and its ink is stronger, so they don't read as one row
/// twice. With one window there is no such row, and panes keep their place.
#[gpui::test]
fn panes_stand_inside_their_window(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::design;
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(640.), px(400.)));
    let mut show = |windows: &[&str]| {
        view.update(cx, |view, cx| {
            let panes = windows.iter().map(|name| browser::Choice {
                window_id: Some((*name).into()),
                window_label: Some((*name).into()),
                ..choice(&format!("pane-{name}"), name)
            });
            view.browser_state.panes = panes.collect();
            view.browser_state.selected_pane = None;
            cx.notify();
        });
        cx.update(|window, cx| {
            cx.set_global(design::InkProbes::default());
            window.draw(cx).clear(cx);
        });
        let left = [1, 2, 3, 4].map(|row| {
            let name = format!("tmux-sidebar-label-{row}");
            cx.debug_bounds(name.leak()).map(|label| label.left())
        });
        (
            left,
            cx.update(|_, cx| cx.global::<design::InkProbes>().0.clone()),
        )
    };
    // Row 0 is the project; with one window its pane is next.
    let (one, _) = show(&["editor"]);
    let place = one[0].unwrap();
    let (two, inks) = show(&["editor", "tests"]);
    let inside = place + px(lattice::BLOCK);
    assert_eq!(two, [place, inside, place, inside].map(Some));
    let theme = view.read_with(cx, |view, _| view.theme());
    let (muted, label) = (design::row_ink(&theme).1, design::row_label(&theme));
    assert_ne!(muted, label);
    assert_eq!(inks["sidebar-label-1"], rgb(muted).into());
    assert_eq!(inks["sidebar-label-2"], rgb(label).into());
}

/// A sidebar row says its agent's state in a word, in that state's own colour
/// (#1076): blue for working and for nothing else.
#[gpui::test]
fn each_state_is_a_word_in_its_own_colour(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::{design, status::Status};
    for (status, word, tone) in [
        ("WORKING", "Working", Status::Working),
        ("DONE", "Done", Status::Done),
        ("FAILED", "Failed", Status::Failed),
    ] {
        let (sender, _receiver) = mpsc::sync_channel(64);
        let (view, cx) = cx.add_window_view(|window, cx| {
            cx.set_global(design::TextProbes::default());
            cx.set_global(design::InkProbes::default());
            let mut view = make_view(window, cx, sender);
            view.browser_state.workspace_agents = Some(
                serde_json::from_value(serde_json::json!({"sessionId":"session-a","revision":1,
                    "phase":"live","rows":[{"key":"agent","sessionId":"session-a","paneId":"pane-a",
                    "name":"Claude","sessionLabel":"x","harness":"claude-code","status":status,
                    "attention":false,"available":true}],"observedSessions":1,
                    "totalSessions":1,"truncatedSessions":0,"truncatedRows":0,"note":null}))
                .unwrap(),
            );
            view
        });
        cx.simulate_resize(size(px(640.), px(400.)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let said = cx.update(|_, cx| cx.global::<design::TextProbes>().0.clone());
        assert_eq!(said.get("agent-word-Sidebar").unwrap(), word);
        let want: Hsla = view.read_with(cx, |v, _| {
            let theme = v.theme();
            rgb(design::row_text(&theme, tone.color(&theme))).into()
        });
        let inks = cx.update(|_, cx| cx.global::<design::InkProbes>().0.clone());
        assert_eq!(inks["agent-glyph-Sidebar"], want, "{status}");
        // As far from a spinner as from a dot.
        let mark = cx.debug_bounds("state-mark").unwrap();
        let gap = cx.debug_bounds("state-word").unwrap().left() - mark.right();
        assert_eq!(gap, px(lattice::TIGHT), "{status}");
    }
}

/// What a screen reader is told about each kind of row (#746).
#[gpui::test]
fn rows_tell_a_screen_reader_their_role_label_and_selection(cx: &mut TestAppContext) {
    use gpui::accesskit::{Node, Role as A11y};
    struct Probe(bezel_motion::Painter);
    let painter = cx.update(|cx| {
        let probe = cx.new(|cx: &mut Context<Probe>| Probe(bezel_motion::Painter::of(cx)));
        probe.read(cx).0
    });
    let theme = Theme::default();
    let bezel = crate::tmux_snapshot::design::palette(&theme);
    let read = |row: &Row, state| {
        let element = pane_row::spoken(render_row(0, row, &theme, &bezel, painter), row, state);
        let role = element.a11y_role();
        let mut node = Node::new(A11y::GenericContainer);
        element.write_a11y_info(&mut node);
        (
            role.unwrap_or(A11y::GenericContainer),
            node.label().map(str::to_owned),
            node.is_selected(),
        )
    };
    let heading = Row {
        label: "sfora".into(),
        aside: Some("spark".into()),
        kind: Kind::Heading,
        target: Some(Target::Session("s".into())),
        ..Row::default()
    };
    assert_eq!(
        read(&heading, None),
        (
            A11y::Button,
            Some("sfora, spark, project".into()),
            Some(false)
        )
    );
    let pane = Row {
        label: "Fix flaky watch reconnect test".into(),
        selected: true,
        target: Some(Target::Pane {
            session: "s".into(),
            id: "p".into(),
        }),
        pane: Some("p".into()),
        ..Row::default()
    };
    assert_eq!(
        read(&pane, Some("Needs input")),
        (
            A11y::Button,
            Some("Fix flaky watch reconnect test, Needs input".into()),
            Some(true)
        )
    );
    let window = Row {
        label: "release".into(),
        kind: Kind::Window,
        ..Row::default()
    };
    assert_eq!(
        read(&window, None),
        (A11y::Label, Some("release, window".into()), Some(false))
    );
    let home = Row {
        label: "Home".into(),
        attention: 2,
        target: Some(Target::Home),
        ..Row::default()
    };
    assert_eq!(read(&home, None).1.as_deref(), Some("Home, 2 need input"));
}

#[gpui::test]
fn hiding_the_sidebar_puts_home_in_the_top_row(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(cx.debug_bounds("tmux-sidebar-home").is_some());
    assert!(cx.debug_bounds("application-home").is_none());
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.sidebar_hidden = true);
        window.draw(cx).clear(cx);
    });
    assert!(cx.debug_bounds("tmux-sidebar-home").is_none());
    let home = cx.debug_bounds("application-home").unwrap();
    receiver.try_iter().for_each(drop);
    cx.simulate_click(home.center(), Modifiers::default());
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::Home { .. }
    ));
}

/// The keyboard walks pane rows like any other row: Ctrl-G, then the open
/// project's heading, its pane, and Enter selects that exact pane.
#[gpui::test]
fn keyboard_reaches_and_opens_a_pane_row(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.panes.push(choice("pane-b", "Shell"));
        view
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("ctrl-g home down down");
    view.read_with(cx, |view, _| {
        assert_eq!(
            view.sidebar_keyboard.selected,
            Some(Target::Pane {
                session: "session-a".into(),
                id: "pane-b".into()
            })
        );
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(cx.debug_bounds("tmux-sidebar-focus-ring").is_some());
    cx.simulate_keystrokes("enter");
    assert!(
        matches!(receiver.try_recv().unwrap(), browser::Command::Pane { request: 8, id } if id == "pane-b")
    );
    assert!(receiver.try_recv().is_err());
}

/// Every way to a pane row's menu opens the same menu, with every pane
/// action in it: the … button (VoiceOver presses it), a right-click, and
/// Shift-F10 on the focused row (#746). VoiceOver on macOS sends no "show
/// menu", so the row offers none; F5 lists every pane action too.
#[gpui::test]
fn the_rows_menu_is_reachable_by_keyboard_and_screen_reader_with_every_item(
    cx: &mut TestAppContext,
) {
    use gpui::accesskit::{Action, Node, Role as A11y};
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| menu_view(window, cx, sender));
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    // Keyboard: Ctrl-G to the rows, down to the pane, Shift-F10.
    cx.simulate_keystrokes("ctrl-g home down shift-f10");
    assert!(view.read_with(cx, |v, _| v.picker.is_some()), "Shift-F10");
    assert!(receiver.try_recv().is_err());
    // The menu holds every pane action, VS Code included.
    cx.simulate_input("vs code");
    cx.simulate_keystrokes("enter");
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::OpenEditor { id, .. } if id == "pane-a"
    ));
    // Screen reader: the … button is a button VoiceOver can press; the
    // row claims no menu action VoiceOver cannot send.
    view.update(cx, |view, cx| {
        let more = view.pane_row_more(1, "pane-a", pane_row::Look::default(), cx);
        assert_eq!(more.a11y_role(), Some(A11y::Button));
        let mut node = Node::new(A11y::Button);
        more.write_a11y_info(&mut node);
        assert_eq!(node.label(), Some("Pane actions"));
        assert!(node.supports_action(Action::Click));
        let row =
            view.sidebar_pane_row(div().id("row"), 1, "pane-a", pane_row::Look::default(), cx);
        let mut node = Node::new(A11y::Button);
        row.write_a11y_info(&mut node);
        assert!(!node.supports_action(Action::ShowContextMenu));
    });
}

/// VoiceOver's press on the … button (AXPress, a Click action) runs the
/// button's own handler, which opens the pane's menu. gpui's test window
/// drops screen-reader requests, so the test calls the handler the button
/// registers.
#[gpui::test]
fn pressing_the_more_button_opens_the_panes_menu(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| menu_view(window, cx, sender));
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    let mut press = view.update(cx, |_, cx| pane_row::spoken_menu("pane-a", cx));
    cx.update(|window, cx| press(None, window, cx));
    assert!(
        view.read_with(cx, |v, _| v.picker.is_some()),
        "the pane menu"
    );
    assert!(
        receiver.try_recv().is_err(),
        "opening the menu sends nothing"
    );
    cx.simulate_keystrokes("enter");
    assert!(
        view.read_with(cx, |v, _| v.pane_actions.is_some()),
        "the menu acts on the pane"
    );
}

/// A pane's menu never opens over a picker that is already open: no second
/// menu, and no selection of another pane behind it.
#[gpui::test]
fn a_pane_menu_waits_for_an_open_picker(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.panes.push(choice("pane-b", "Shell"));
        view
    });
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    view.update_in(cx, |view, window, cx| view.open_picker(window, cx));
    assert!(view.read_with(cx, |v, _| v.picker.is_some()));
    let request = view.read_with(cx, |v, _| v.browser_request);
    view.update_in(cx, |view, window, cx| {
        view.open_pane_menu("pane-b", window, cx)
    });
    assert!(
        receiver.try_recv().is_err(),
        "pane-b is not selected behind the picker"
    );
    assert_eq!(view.read_with(cx, |v, _| v.browser_request), request);
    // The same request with the picker closed selects pane-b for its menu.
    view.update(cx, |view, _| view.picker = None);
    view.update_in(cx, |view, window, cx| {
        view.open_pane_menu("pane-b", window, cx)
    });
    assert!(
        matches!(receiver.try_recv().unwrap(), browser::Command::Pane { id, .. } if id == "pane-b")
    );
}

/// The Home row counts the agents across the fleet that need input, and says
/// so to a screen reader; a stale or invalid roster counts none.
#[gpui::test]
fn the_home_row_counts_agents_that_need_input(cx: &mut TestAppContext) {
    use gpui::accesskit::{Node, Role as A11y};
    let roster = |request: u64, attention: [bool; 3]| {
        let rows: Vec<_> = attention
            .iter()
            .enumerate()
            .map(|(i, attention)| {
                serde_json::json!({"key":format!("k{i}"),"sessionId":"s","paneId":format!("p{i}"),
                    "name":"Agent","sessionLabel":"S","machineLabel":"M","serverLabel":"S",
                    "status":"WORKING","attention":attention,"available":true})
            })
            .collect();
        serde_json::from_value(serde_json::json!({"request":request,"scope":2,"revision":3,
            "phase":"live","selectedKey":null,"observedSessions":1,"totalSessions":1,
            "truncatedSessions":0,"truncatedRows":0,"note":null,"rows":rows}))
        .unwrap()
    };
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| menu_view(window, cx, sender));
    for (request, attention, spoken) in [
        (7, [true, false, false], "Home, 1 needs input"),
        (7, [true, true, false], "Home, 2 need input"),
        (7, [false, false, false], "Home"),
        (6, [true, true, true], "Home"),
    ] {
        view.update(cx, |view, cx| {
            view.browser_state.workspace_fleet_agents = Some(roster(request, attention));
            let expected = attention.iter().filter(|a| **a).count();
            assert_eq!(
                pane_row::waiting_agents(&view.browser_state),
                if request == 7 { expected } else { 0 }
            );
            let mut node = Node::new(A11y::Button);
            view.sidebar_home_row(bezel_motion::Painter::of(cx), false, cx)
                .write_a11y_info(&mut node);
            assert_eq!(
                node.label(),
                Some(spoken),
                "{attention:?} at request {request}"
            );
        });
    }
}

#[test]
fn home_counts_waiting_agents_from_homes_roster_without_a_fleet_publication() {
    let mut state = browser::State::default();
    assert_eq!(pane_row::waiting_agents(&state), 0);
    state.home_agents = Some(
        serde_json::from_value(serde_json::json!({
            "revision":1,"phase":"live","observedSessions":1,"totalSessions":1,
            "truncatedSessions":0,"truncatedRows":0,"note":null,
            "rows":[
                {"key":"a","sessionId":"s","paneId":"p","name":"Codex","sessionLabel":"x",
                 "status":"BLOCKED","attention":true,"available":true},
                {"key":"b","sessionId":"s","paneId":"q","name":"Claude","sessionLabel":"x",
                 "status":"WORKING","attention":false,"available":true}
            ]
        }))
        .unwrap(),
    );
    assert_eq!(pane_row::waiting_agents(&state), 1);
}

/// The … button lies on the state, at the edge other rows' states have. The
/// state goes under the pointer or the keyboard and nothing moves (#1028).
#[gpui::test]
fn the_more_button_takes_the_states_place_and_moves_nothing(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.workspace_agents = Some(
            serde_json::from_value(serde_json::json!({"sessionId":"session-a","revision":1,
                "phase":"live","rows":[{"key":"agent","sessionId":"session-a","paneId":"pane-a",
                "name":"Rate limiting for the upload route","sessionLabel":"x",
                "harness":"claude-code","status":"IDLE","attention":true,"available":true}],
                "observedSessions":1,"totalSessions":1,"truncatedSessions":0,
                "truncatedRows":0,"note":null}))
            .unwrap(),
        );
        view
    });
    cx.simulate_resize(size(px(900.), px(400.)));
    let places = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        [
            "tmux-sidebar-pane:pane-a",
            "tmux-sidebar-title-1",
            "tmux-sidebar-pane-state-1",
            "tmux-sidebar-pane-menu-1",
        ]
        .map(|id| cx.debug_bounds(id).unwrap())
    };
    let rest = places(cx);
    let [row, title, state, more] = rest;
    assert_eq!(row.right() - state.right(), px(8.));
    assert_eq!(more.right(), state.right());
    assert!(title.right() <= state.left(), "{title:?} {state:?}");
    cx.simulate_mouse_move(row.center(), None, Modifiers::default());
    assert_eq!(places(cx), rest, "under the pointer");
    cx.simulate_mouse_move(point(px(800.), px(300.)), None, Modifiers::default());
    cx.simulate_keystrokes("ctrl-g home down");
    assert!(view.read_with(cx, |view, _| view.sidebar_keyboard.active));
    assert_eq!(places(cx), rest, "on the keyboard");
    // What is out of sight is still said.
    let tree = cx.update(|window, cx| {
        window.set_a11y_active_for_test(true);
        window.draw(cx).clear(cx);
        window.debug_a11y_tree_json().unwrap()
    });
    assert!(tree.contains("Needs input"), "{tree}");
}

/// The … button has no plate of its own: an opaque one shows as a disc on the
/// see-through selected row. A long title in a row with no state has the whole
/// row at rest, and fades out before the button only while that shows, under
/// the pointer or the keyboard. Nothing moves (#1028).
#[gpui::test]
fn a_title_gives_way_to_the_more_button_only_while_it_shows(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::faded::last_end;
    let name = "a-shell-with-a-title-that-is-far-too-long-for-its-row";
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.panes = vec![choice("pane-a", name)];
        view
    });
    cx.simulate_resize(size(px(900.), px(400.)));
    let draw = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let places = ["tmux-sidebar-pane:pane-a", "tmux-sidebar-label-1"]
            .map(|id| cx.debug_bounds(id).unwrap());
        (places, last_end(name).unwrap())
    };
    let more = |cx: &mut VisualTestContext| cx.debug_bounds("tmux-sidebar-pane-menu-1").unwrap();
    let (places, end) = draw(cx);
    let [row, title] = places;
    assert!(cx.debug_bounds("tmux-sidebar-pane-state-1").is_none());
    assert_eq!(row.right() - title.right(), px(lattice::GAP));
    assert_eq!(end, Some(title.right()), "the whole row at rest");
    let covered = Some(more(cx).left());
    assert!(covered < end);

    cx.simulate_mouse_move(row.center(), None, Modifiers::default());
    assert_eq!(draw(cx), (places, covered), "under the pointer");
    // Also with the pointer on the button itself.
    let button = more(cx).center();
    cx.simulate_mouse_move(button, None, Modifiers::default());
    assert_eq!(draw(cx), (places, covered), "on the button");
    cx.simulate_mouse_move(point(px(800.), px(300.)), None, Modifiers::default());
    assert_eq!(draw(cx), (places, end), "the pointer has left");
    cx.simulate_keystrokes("ctrl-g home down");
    assert_eq!(draw(cx), (places, covered), "on the keyboard");

    view.update(cx, |view, cx| {
        for selected in [true, false] {
            for focused in [true, false] {
                let look = pane_row::Look { selected, focused };
                let mut more = view.pane_row_more(1, "pane-a", look, cx);
                assert!(more.style().background.is_none(), "{selected} {focused}");
            }
        }
    });
}

/// The words after a title go under the … button the same way.
#[gpui::test]
fn the_words_after_a_title_give_way_to_the_more_button(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::faded::last_end;
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.workspace_agents = Some(
            serde_json::from_value(serde_json::json!({"sessionId":"session-a","revision":1,
                "phase":"live","rows":[{"key":"agent","sessionId":"session-a","paneId":"pane-a",
                "name":"Session cookies","sessionLabel":"x",
                "harness":"claude-code","status":"IDLE","attention":false,"available":true}],
                "observedSessions":1,"totalSessions":1,"truncatedSessions":0,
                "truncatedRows":0,"note":null}))
            .unwrap(),
        );
        view
    });
    cx.simulate_resize(size(px(900.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let words = cx.debug_bounds("tmux-sidebar-words-1").unwrap();
    let label = cx.debug_bounds("tmux-sidebar-label-1").unwrap();
    // A sidebar in which they just fit.
    let width = lattice::size::SIDEBAR - f32::from(label.right() - words.right()).floor();
    view.update(cx, |view, cx| {
        view.sidebar_resize
            .set_width(width.max(lattice::size::SIDEBAR_MIN));
        cx.notify();
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let row = cx.debug_bounds("tmux-sidebar-pane:pane-a").unwrap();
    let words = cx.debug_bounds("tmux-sidebar-words-1").unwrap();
    let more = cx.debug_bounds("tmux-sidebar-pane-menu-1").unwrap();
    assert!(words.right() > more.left(), "{words:?} {more:?}");
    assert_eq!(last_end(" · Claude"), Some(None), "whole at rest");
    cx.simulate_mouse_move(row.center(), None, Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert_eq!(last_end(" · Claude"), Some(Some(more.left())));
}

/// A title that is whole at rest but goes under the … button is in the row's
/// tooltip, and one that never fades has none.
#[gpui::test]
fn a_title_that_fades_only_on_hover_is_in_the_tooltip(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::faded::last;
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = menu_view(window, cx, sender);
        view.browser_state.panes = vec![choice("pane-a", "a shell with a title that just fits")];
        view.sidebar_resize.set_width(lattice::size::SIDEBAR_MAX);
        view
    });
    cx.simulate_resize(size(px(900.), px(400.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let title = cx.debug_bounds("tmux-sidebar-title-1").unwrap();
    let label = cx.debug_bounds("tmux-sidebar-label-1").unwrap();
    let spare = f32::from(label.right() - title.right());
    let fits = lattice::size::SIDEBAR_MAX - spare.floor();
    assert!(fits > lattice::size::SIDEBAR_MIN, "{fits}");
    for (width, told) in [(fits, true), (fits + pane_row::MORE_ROOM, false)] {
        view.update(cx, |view, cx| {
            view.sidebar_resize.set_width(width);
            cx.notify();
        });
        cx.simulate_mouse_move(point(px(800.), px(300.)), None, Modifiers::default());
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let row = cx.debug_bounds("tmux-sidebar-pane:pane-a").unwrap();
        let title = cx.debug_bounds("tmux-sidebar-title-1").unwrap();
        assert!(title.right() <= row.right() - px(lattice::GAP), "{width}");
        assert_eq!(last("a shell with a title that just fits"), Some(false));
        cx.simulate_mouse_move(title.center(), None, Modifiers::default());
        cx.executor()
            .advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let shows = cx.debug_bounds("tmux-full-text-tooltip").is_some();
        assert_eq!(shows, told, "{width}");
    }
}
