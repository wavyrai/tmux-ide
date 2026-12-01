//! The seam with a second kind that only these tests know: what the host
//! does for any kind (input, icon, header, placement, teardown), with the
//! kind supplying nothing but its own file.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;
use crate::tmux_snapshot::{fit_test_support::fixture_view, keys::Input};
use core::prelude::v1::test;
use std::{
    cell::RefCell,
    sync::{Arc, mpsc},
};

thread_local! {
    /// What the stub kind claims, by pane.
    static CLAIMS: RefCell<BTreeMap<String, Claim>> = RefCell::default();
    /// Every key the stub panels were given.
    static KEYS: RefCell<Vec<String>> = RefCell::default();
    /// How many times a stub panel was told another panel took a key.
    static YIELDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// The stub panels' own field, when a test gives them one.
    static FIELD: RefCell<Option<FocusHandle>> = RefCell::default();
    /// Whether a stub panel opened now makes a field its body owns, the only
    /// holder of its handle, as S5's composer is.
    static OWNED_FIELD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

struct Stub;
static STUB: Stub = Stub;

impl PanelKind for Stub {
    fn name(&self) -> &'static str {
        "stub"
    }
    fn claim(&self, pane: &str, _: &browser::State) -> Option<Claim> {
        CLAIMS.with(|claims| claims.borrow().get(pane).copied())
    }
    fn icon(&self, _: &str, _: &browser::State) -> &'static str {
        "icons/stub.svg"
    }
    fn open(&self, _: &str, _: WeakEntity<SnapshotView>, cx: &mut App) -> Box<dyn Panel> {
        Box::new(StubPanel {
            body: cx.new(|cx| StubBody {
                field: OWNED_FIELD
                    .with(std::cell::Cell::get)
                    .then(|| cx.focus_handle()),
            }),
        })
    }
}

struct StubBody {
    /// A field only this body holds: it goes with the panel.
    field: Option<FocusHandle>,
}
impl Render for StubBody {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let field = (self.field.clone()).or_else(|| FIELD.with(|field| field.borrow().clone()));
        div()
            .size_full()
            .debug_selector(|| "stub-body".into())
            // A stand-in for S5's composer: the field's focus is inside the
            // body, so its keys bubble up through the terminal element.
            .when_some(field, |body, field| body.track_focus(&field))
    }
}

struct StubPanel {
    body: Entity<StubBody>,
}
impl Panel for StubPanel {
    fn kind(&self) -> &'static str {
        "stub"
    }
    fn sync(&mut self, _: &browser::State, _: &Theme, _: &mut App) -> bool {
        false
    }
    fn body(&self) -> AnyView {
        self.body.clone().into()
    }
    fn header(&self, _: &Host, _: &mut App) -> Option<AnyElement> {
        Some(
            div()
                .debug_selector(|| "stub-header".into())
                .into_any_element(),
        )
    }
    /// Takes nothing: the host must swallow the keys itself.
    fn key(&mut self, event: &KeyDownEvent, _: &Host, _: &mut Window, _: &mut App) -> bool {
        KEYS.with(|keys| keys.borrow_mut().push(event.keystroke.unparse()));
        false
    }
    fn yield_input(&mut self, _: &mut App) {
        YIELDS.with(|yields| yields.set(yields.get() + 1));
    }
    fn focus(&self, cx: &App) -> Option<FocusHandle> {
        (self.body.read(cx).field.clone()).or_else(|| FIELD.with(|field| field.borrow().clone()))
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
}

fn claim(pane: &str, claim: Option<Claim>) {
    CLAIMS.with(|claims| {
        let mut claims = claims.borrow_mut();
        match claim {
            Some(claim) => claims.insert(pane.into(), claim),
            None => claims.remove(pane),
        };
    });
}

/// One pane, selected and focused, with the stub kind registered.
fn open(
    cx: &mut TestAppContext,
) -> (
    Entity<SnapshotView>,
    mpsc::Receiver<browser::Command>,
    &mut VisualTestContext,
) {
    CLAIMS.with(|claims| claims.borrow_mut().clear());
    KEYS.with(|keys| keys.borrow_mut().clear());
    YIELDS.with(|yields| yields.set(0));
    FIELD.with(|field| field.borrow_mut().take());
    OWNED_FIELD.with(|owned| owned.set(false));
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        fixture_view(
            window,
            cx,
            sender,
            7,
            browser::State {
                surface: browser::Surface::Workspace,
                ..Default::default()
            },
        )
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.panels.register(&STUB);
            stage(view, window, cx);
        })
    });
    (view, receiver, cx)
}

/// One 11 by 9 pane, `pane-a`, selected and clicked into.
pub(super) fn stage(view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    use herdr_client::protocol::{CellData, FrameData};
    let frame = Arc::new(FrameData {
        width: 11,
        height: 9,
        cursor: None,
        hyperlinks: vec![],
        graphics: vec![],
        cells: vec![
            CellData {
                symbol: " ".into(),
                fg: 0,
                bg: 0,
                modifier: 0,
                skip: false,
                hyperlink: None
            };
            99
        ],
    });
    let frame = crate::tmux_snapshot::display_frame::DisplayFrame::Legacy(frame);
    view.frame = Some(frame.clone());
    view.browser_state.frame = Some(frame);
    view.browser_state.request = 7;
    view.browser_state.input_ready = true;
    view.browser_state.selected_session = Some("session".into());
    view.browser_state.regions =
        serde_json::from_str(r#"[{"id":"pane-a","left":0,"top":0,"width":11,"height":9}]"#)
            .unwrap();
    view.browser_state.panes = vec![browser::Choice {
        id: "pane-a".into(),
        label: "pane-a".into(),
        pane_count: None,
        window_id: Some("window".into()),
        browser_icon: None,
        display_name_source: None,
        window_label: None,
        largest_window: None,
    }];
    view.browser_state.selected_pane = Some("pane-a".into());
    view.input_geometry = Some((
        Bounds::new(point(px(0.), px(0.)), size(px(500.), px(500.))),
        Bounds::default(),
    ));
    view.input_cell_width = Some(10.);
    view.painted_frame = view.frame.clone();
    view.terminal_click(
        &MouseDownEvent {
            position: view.test_cell_point(0.5, 0.25),
            button: MouseButton::Left,
            ..Default::default()
        },
        window,
        cx,
    );
}

/// Keys, a paste, queued input and IME text, and what reached the pane.
fn type_everything(
    view: &Entity<SnapshotView>,
    receiver: &mpsc::Receiver<browser::Command>,
    cx: &mut VisualTestContext,
) -> Vec<String> {
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("rm -rf x".into())));
    receiver.try_iter().for_each(drop);
    // Shift-End scrolls a terminal pane back to its live screen
    // (`Input::Scroll`), which `queue_input` does not refuse on its own.
    cx.simulate_keystrokes("q enter ctrl-c alt-b space tab cmd-v shift-end");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            use gpui::EntityInputHandler as _;
            view.replace_and_mark_text_in_range(None, "か", None, window, cx);
            view.replace_text_in_range(None, "漢字", window, cx);
            view.queue_input(Input::Paste("rm -rf x\n".into()), cx);
            view.queue_input(Input::Key("Enter".into()), cx);
        })
    });
    receiver
        .try_iter()
        .filter_map(|c| match c {
            browser::Command::Input { input, .. } if !matches!(input, Input::Resize { .. }) => {
                Some(format!("{input:?}"))
            }
            _ => None,
        })
        .collect()
}

fn draw(cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.draw(cx).clear(cx));
}

#[gpui::test]
fn a_painted_panel_of_any_kind_keeps_all_input_from_its_pane(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    // Before any frame mounts a body: the claim alone guards the pane.
    assert!(view.read_with(cx, |view, _| view.panel_owns_input()));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| assert!(!view.accepts_text(window, cx)));
    });
    assert_eq!(type_everything(&view, &receiver, cx), Vec::<String>::new());
    // The stub saw the keys, and took none of them.
    let keys = KEYS.with(|keys| keys.borrow().clone());
    assert!(keys.contains(&"ctrl-c".to_owned()), "{keys:?}");
    assert!(keys.contains(&"cmd-v".to_owned()), "{keys:?}");
    // Cmd-V stops at the host though the panel did not take it (review K2).
    let paste = crate::tmux_snapshot::fit_test_support::key_down("cmd-v");
    let swallowed =
        cx.update(|window, cx| view.update(cx, |view, cx| view.panel_key(&paste, window, cx)));
    assert!(swallowed, "Cmd-V was not swallowed");
    draw(cx);
    assert_eq!(type_everything(&view, &receiver, cx), Vec::<String>::new());
}

/// The control: the same input reaches a pane no panel paints over, and a
/// pane whose panel is only kept.
#[gpui::test]
fn a_pane_without_a_painted_panel_takes_input(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    assert!(!type_everything(&view, &receiver, cx).is_empty());
    claim("pane-a", Some(Claim::Kept));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert!(!view.read_with(cx, |view, _| view.panel_owns_input()));
    assert!(!type_everything(&view, &receiver, cx).is_empty());
    assert!(
        cx.debug_bounds("stub:pane-a").is_none(),
        "a kept panel paints"
    );
}

#[gpui::test]
fn the_host_places_a_panel_and_gives_it_its_icon_and_header(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    let shell = cx.debug_bounds("stub:pane-a").expect("the shell is placed");
    let body = cx.debug_bounds("stub-body").expect("the body is mounted");
    assert_eq!(shell, body);
    assert!(
        cx.debug_bounds("stub-header").is_some(),
        "the header is the stub's"
    );
    view.update(cx, |view, cx| {
        assert_eq!(view.panel_icon("pane-a"), Some("icons/stub.svg"));
        assert!(view.browser_header("pane-a", cx).is_some());
    });
}

#[gpui::test]
fn a_panel_goes_when_its_kind_lets_go_of_the_pane(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    let body = view.read_with(cx, |view, _| {
        let panel = view.panels.get("pane-a").unwrap();
        panel
            .as_any()
            .downcast_ref::<StubPanel>()
            .unwrap()
            .body
            .downgrade()
    });
    claim("pane-a", None);
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert!(view.read_with(cx, |view, _| view.panels.get("pane-a").is_none()));
    assert!(cx.debug_bounds("stub:pane-a").is_none());
    cx.run_until_parked();
    assert!(body.upgrade().is_none(), "the body entity was released");
    assert!(view.read_with(cx, |view, _| view.panel_icon("pane-a").is_none()));
    assert!(!type_everything(&view, &receiver, cx).is_empty());
}

/// The reader is asked first: a pane both kinds claim is the reader's.
#[gpui::test]
fn the_first_registered_kind_owns_a_pane(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |view, cx| {
        view.browser_state.readers.insert(
            "pane-a".into(),
            Arc::new(crate::tmux_snapshot::reader::Published {
                name: "notes.md".into(),
                status: crate::tmux_snapshot::reader::Status::Ready,
                doc: Some(Arc::new(bezel_markdown::parse("# Notes\n"))),
                generation: 1,
                ..Default::default()
            }),
        );
        cx.notify();
    });
    draw(cx);
    assert!(cx.debug_bounds("reader:pane-a").is_some());
    assert!(cx.debug_bounds("stub:pane-a").is_none());
    view.read_with(cx, |view, _| {
        assert_eq!(view.panel_icon("pane-a"), Some("icons/note.svg"));
    });
}

/// A key for one panel tells the others (the reader closes its find there).
#[gpui::test]
fn a_key_for_one_panel_is_yielded_by_the_others(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    claim("pane-b", Some(Claim::Painted));
    let key = |pane: &str, view: &Entity<SnapshotView>, cx: &mut VisualTestContext| {
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.browser_state.selected_pane = Some(pane.into());
                view.panel_key(
                    &crate::tmux_snapshot::fit_test_support::key_down("q"),
                    window,
                    cx,
                )
            })
        })
    };
    assert!(key("pane-a", &view, cx));
    assert_eq!(
        YIELDS.with(std::cell::Cell::get),
        0,
        "no other panel is open"
    );
    assert!(key("pane-b", &view, cx));
    assert_eq!(
        YIELDS.with(std::cell::Cell::get),
        1,
        "pane-a yields to pane-b"
    );
}

/// A key that arrives before the frame that mounts a reader finds its
/// document: the host gives the panel the publication first.
#[gpui::test]
fn a_key_before_the_first_frame_reaches_a_reader_with_its_document(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.readers.insert(
                "pane-a".into(),
                Arc::new(crate::tmux_snapshot::reader::Published {
                    name: "notes.md".into(),
                    status: crate::tmux_snapshot::reader::Status::Ready,
                    doc: Some(Arc::new(bezel_markdown::parse("# Notes\n\nbody\n"))),
                    generation: 1,
                    ..Default::default()
                }),
            );
            let cmd_f = crate::tmux_snapshot::fit_test_support::key_down("cmd-f");
            assert!(view.panel_key(&cmd_f, window, cx));
            assert!(
                view.reader_find_open(),
                "find opened on the unmounted reader"
            );
        })
    });
}

/// A panel with its own field (S5's composer): a click focuses the field,
/// and the host leaves the field's keys alone instead of swallowing them.
/// Nothing reaches the pane either way.
#[gpui::test]
fn a_panel_with_its_own_field_keeps_its_keys_there(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    let field = cx.update(|_, cx| cx.focus_handle());
    FIELD.with(|slot| *slot.borrow_mut() = Some(field.clone()));
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    // While the terminal's focus holds the keyboard, the panel's key handler
    // gets the key and the host swallows it, field or not (review K10).
    let key = crate::tmux_snapshot::fit_test_support::key_down("q");
    let swallowed =
        cx.update(|window, cx| view.update(cx, |view, cx| view.panel_key(&key, window, cx)));
    assert!(swallowed, "the key was not swallowed");
    assert_eq!(KEYS.with(|keys| keys.borrow().clone()), ["q"]);
    KEYS.with(|keys| keys.borrow_mut().clear());
    let shell = cx.debug_bounds("stub:pane-a").unwrap();
    cx.simulate_mouse_down(shell.center(), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(shell.center(), MouseButton::Left, Modifiers::default());
    cx.update(|window, _| assert!(field.is_focused(window), "the click focused the field"));
    let key = crate::tmux_snapshot::fit_test_support::key_down("q");
    let swallowed =
        cx.update(|window, cx| view.update(cx, |view, cx| view.panel_key(&key, window, cx)));
    assert!(!swallowed, "the field's key was swallowed");
    assert!(
        KEYS.with(|keys| keys.borrow().is_empty()),
        "the stub's key handler ran"
    );
    assert_eq!(type_everything(&view, &receiver, cx), Vec::<String>::new());
}

/// Two panes side by side, `pane-b` selected.
fn two_panes(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    view.update(cx, |view, cx| {
        view.browser_state.regions = serde_json::from_str(
            r#"[{"id":"pane-a","left":0,"top":0,"width":5,"height":9},
                {"id":"pane-b","left":6,"top":0,"width":5,"height":9}]"#,
        )
        .unwrap();
        let mut b = view.browser_state.panes[0].clone();
        b.id = "pane-b".into();
        b.label = "pane-b".into();
        view.browser_state.panes.push(b);
        view.browser_state.selected_pane = Some("pane-b".into());
        cx.notify();
    });
}

/// A click in a panel over a pane that is not selected selects that pane,
/// so the next keys go to the panel and not to the other pane (review F2).
#[gpui::test]
fn a_click_in_a_panel_selects_its_pane(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    claim("pane-a", Some(Claim::Painted));
    two_panes(&view, cx);
    draw(cx);
    let shell = cx.debug_bounds("stub:pane-a").unwrap();
    cx.simulate_mouse_down(shell.center(), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(shell.center(), MouseButton::Left, Modifiers::default());
    let selected = view.read_with(cx, |view, _| view.browser_state.selected_pane.clone());
    assert_eq!(selected.as_deref(), Some("pane-a"));
    assert!(view.read_with(cx, |view, _| view.panel_owns_input()));
}

/// A pane another kind now claims gets that kind's panel, also when the
/// pane is not on screen (review T1).
#[gpui::test]
fn a_pane_claimed_by_another_kind_drops_the_old_panel(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    claim("pane-z", Some(Claim::Painted));
    let key = crate::tmux_snapshot::fit_test_support::key_down("q");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            // `pane-z` is in no card: only a key opens its panel.
            view.browser_state.selected_pane = Some("pane-z".into());
            assert!(view.panel_key(&key, window, cx));
            assert_eq!(view.panels.get("pane-z").map(|p| p.kind()), Some("stub"));
            view.browser_state.readers.insert(
                "pane-z".into(),
                Arc::new(crate::tmux_snapshot::reader::Published {
                    name: "notes.md".into(),
                    status: crate::tmux_snapshot::reader::Status::Ready,
                    ..Default::default()
                }),
            );
            view.browser_state.selected_pane = Some("pane-a".into());
            cx.notify();
        })
    });
    draw(cx);
    assert!(
        view.read_with(cx, |view, _| view.panels.get("pane-z").is_none()),
        "the stub's panel outlived its claim"
    );
}

/// What reached any pane from `keys` typed and committed IME text, with the
/// focus wherever it is (no direct `queue_input`).
fn typed(
    view: &Entity<SnapshotView>,
    receiver: &mpsc::Receiver<browser::Command>,
    cx: &mut VisualTestContext,
    keys: &str,
) -> Vec<String> {
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("rm -rf x".into())));
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes(keys);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            use gpui::EntityInputHandler as _;
            view.replace_text_in_range(None, "漢字", window, cx);
        })
    });
    receiver
        .try_iter()
        .filter_map(|c| match c {
            browser::Command::Input { id, input, .. } if !matches!(input, Input::Resize { .. }) => {
                Some(format!("{id}:{input:?}"))
            }
            _ => None,
        })
        .collect()
}

const FIELD_KEYS: &str = "enter backspace ctrl-c up tab escape cmd-v q";

/// The selection moves to a terminal pane (a tmux-side pane change) while a
/// panel's own field keeps the focus: nothing typed in the field reaches the
/// terminal pane, and nothing does after the panel lets go of its pane
/// either (review item 4).
#[gpui::test]
fn keys_in_a_panels_field_never_reach_the_pane_selected_after_it(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    let field = cx.update(|_, cx| cx.focus_handle());
    FIELD.with(|slot| *slot.borrow_mut() = Some(field.clone()));
    claim("pane-a", Some(Claim::Painted));
    two_panes(&view, cx);
    view.update(cx, |view, cx| {
        view.browser_state.selected_pane = Some("pane-a".into());
        cx.notify();
    });
    draw(cx);
    let shell = cx.debug_bounds("stub:pane-a").unwrap();
    cx.simulate_mouse_down(shell.center(), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(shell.center(), MouseButton::Left, Modifiers::default());
    cx.update(|window, _| assert!(field.is_focused(window)));
    assert_eq!(
        typed(&view, &receiver, cx, FIELD_KEYS),
        Vec::<String>::new()
    );

    view.update(cx, |view, cx| {
        view.browser_state.selected_pane = Some("pane-b".into());
        cx.notify();
    });
    draw(cx);
    cx.update(|window, _| assert!(field.is_focused(window), "the field kept the focus"));
    assert_eq!(
        typed(&view, &receiver, cx, FIELD_KEYS),
        Vec::<String>::new()
    );

    claim("pane-a", None);
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert_eq!(
        typed(&view, &receiver, cx, FIELD_KEYS),
        Vec::<String>::new()
    );

    // The field went while it had the keyboard: input waits for a click.
    // The control: after a click in pane-b, a key reaches it.
    let at = view.read_with(cx, |view, _| view.test_cell_point(8.5, 2.));
    cx.simulate_mouse_down(at, MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(at, MouseButton::Left, Modifiers::default());
    let sent = typed(&view, &receiver, cx, "q");
    assert!(sent.iter().any(|c| c.starts_with("pane-b:")), "{sent:?}");
}

/// A panel whose body owns its field's only handle (S5's composer) goes
/// while that field has the keyboard. The handle goes with it, the window
/// gives the keyboard to the terminal, and the default `holds_focus` makes
/// input wait for a click: nothing typed reaches the pane (review G5).
#[gpui::test]
fn keys_in_a_field_that_goes_with_its_panel_reach_no_pane(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    OWNED_FIELD.with(|owned| owned.set(true));
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    let shell = cx.debug_bounds("stub:pane-a").unwrap();
    cx.simulate_mouse_down(shell.center(), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(shell.center(), MouseButton::Left, Modifiers::default());
    let field_focused = cx.update(|window, cx| {
        let panel = view.read(cx).panels.get("pane-a").unwrap();
        panel
            .focus(cx)
            .is_some_and(|field| field.is_focused(window))
    });
    assert!(field_focused, "the click focused the body's field");
    claim("pane-a", None);
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    draw(cx);
    cx.update(|window, cx| {
        assert!(
            view.read(cx).terminal_focus.is_focused(window),
            "the terminal took the keyboard back"
        );
    });
    assert_eq!(
        typed(&view, &receiver, cx, FIELD_KEYS),
        Vec::<String>::new()
    );
}

/// A kept panel (a reader whose reads fail) holds no field: its pane's
/// terminal takes keys across frames, with no click (review N1, G7).
#[gpui::test]
fn a_kept_panels_terminal_takes_keys_frame_after_frame(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    // Painted first, so the panel is open when it is only kept.
    claim("pane-a", Some(Claim::Painted));
    view.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert!(view.read_with(cx, |view, _| view.panels.get("pane-a").is_some()));
    claim("pane-a", Some(Claim::Kept));
    view.update(cx, |_, cx| cx.notify());
    for _ in 0..3 {
        draw(cx);
        view.update(cx, |_, cx| cx.notify());
    }
    draw(cx);
    assert!(
        view.read_with(cx, |view, _| view.panels.get("pane-a").is_some()),
        "kept"
    );
    let sent = typed(&view, &receiver, cx, "q");
    assert!(sent.iter().any(|c| c.starts_with("pane-a:")), "{sent:?}");
}

#[path = "renders.rs"]
mod renders;
