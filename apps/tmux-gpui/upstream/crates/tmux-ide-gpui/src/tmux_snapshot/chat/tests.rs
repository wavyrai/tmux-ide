//! The chat panel in the app's window, over a fake lane: which panes it
//! paints, where keys go, what the link shows, and what a token renders.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::{
    conn::{Hub, Lane, Store},
    *,
};
use crate::chat_kit::model::{Item, Link};
use crate::tmux_snapshot::{agent_spinner, fit_test_support::fixture_view, terminal_render};
use core::prelude::v1::test;
use herdr_client::{
    protocol::{CellData, FrameData},
    tmux_daemon::{
        CatalogSource, ChatCommand, ChatHarness, ChatItem, ChatLink, ChatStatus, CommandReply,
        LaneState, RequestId, SendError,
    },
    tmux_topology::ChatBadge,
};
use serde_json::json;
use std::sync::mpsc;

/// What the fake lane holds for one chat, and what it was sent.
struct FakeChat {
    items: Vec<ChatItem>,
    status: Option<ChatStatus>,
    link: ChatLink,
    version: u64,
}

#[derive(Default)]
struct Fake {
    lane: Option<LaneState>,
    chats: std::collections::BTreeMap<ChatId, FakeChat>,
    sent: Vec<(ChatId, ChatCommand)>,
    spawned: usize,
    /// Refuse every command as not live, as `ChatLane::send` does when the
    /// lane dropped between the frame and the send.
    refuse: bool,
}

#[derive(Clone, Default)]
struct FakeLane(Rc<RefCell<Fake>>);

impl Lane for FakeLane {
    fn follow(&self, chat: ChatId) {
        self.0.borrow_mut().chats.entry(chat).or_insert(FakeChat {
            items: Vec::new(),
            status: None,
            link: ChatLink::Opening,
            version: 1,
        });
    }
    fn unfollow(&self, chat: &ChatId) {
        self.0.borrow_mut().chats.remove(chat);
    }
    fn send(&self, chat: &ChatId, command: ChatCommand) -> Result<RequestId, SendError> {
        let mut fake = self.0.borrow_mut();
        // As `ChatLane::send`: nothing goes out unless the lane is live.
        if fake.refuse || fake.lane.is_some_and(|lane| lane != LaneState::Live) {
            return Err(SendError::NotLive);
        }
        fake.sent.push((chat.clone(), command));
        Ok(RequestId(fake.sent.len() as u64))
    }
    fn read(&self, chat: &ChatId, read: &mut dyn FnMut(Store<'_>)) {
        let fake = self.0.borrow();
        if let Some(c) = fake.chats.get(chat) {
            read(Store {
                items: &c.items,
                status: c.status.as_ref(),
                link: c.link,
                omitted: 0,
                version: c.version,
            });
        }
    }
    fn state(&self) -> LaneState {
        self.0.borrow().lane.unwrap_or(LaneState::Live)
    }
    fn take_replies(&self) -> Vec<CommandReply> {
        Vec::new()
    }
}

impl FakeLane {
    fn edit(&self, edit: impl FnOnce(&mut FakeChat)) {
        let mut fake = self.0.borrow_mut();
        let chat = fake
            .chats
            .get_mut(&chat_id())
            .expect("the chat is followed");
        edit(chat);
        chat.version += 1;
    }
    fn sent(&self) -> Vec<ChatCommand> {
        self.0.borrow_mut().sent.drain(..).map(|(_, c)| c).collect()
    }
}

fn chat_id() -> ChatId {
    ChatId::try_from("chat_window0001".to_owned()).unwrap()
}

fn item(value: serde_json::Value) -> ChatItem {
    serde_json::from_value(value).unwrap()
}

fn user(id: u64, text: &str) -> ChatItem {
    item(
        json!({"id": format!("i{id}"), "revision": 1, "seq": id, "turn": 1, "type": "user",
        "text": text, "clientMsgId": null, "by": "lane:x"}),
    )
}

fn said(id: u64, revision: u64, text: &str) -> ChatItem {
    item(
        json!({"id": format!("i{id}"), "revision": revision, "seq": id, "turn": 1,
        "type": "agent_text", "text": text}),
    )
}

fn waiting(id: u64) -> ChatItem {
    item(
        json!({"id": format!("i{id}"), "revision": 1, "seq": id, "turn": 1, "type": "permission",
        "key": "p1", "toolCallId": null, "title": "Run ls", "detail": "ls",
        "options": [{"optionId": "yes", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "no", "name": "Reject", "kind": "reject_once"}],
        "state": {"status": "pending"}}),
    )
}

fn status(phase: &str) -> ChatStatus {
    serde_json::from_value(json!({"phase": phase, "harness": "claude-code",
        "title": {"text": "New chat", "source": "default"},
        "login": {"kind": "api_key", "label": "Claude API key"},
        "lastStopReason": null, "mode": null, "usage": null}))
    .unwrap()
}

struct Root {
    content: AnyView,
    view: Entity<SnapshotView>,
}
impl Render for Root {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.content.clone())
    }
}

struct Open<'a> {
    view: Entity<SnapshotView>,
    receiver: mpsc::Receiver<browser::Command>,
    lane: FakeLane,
    cx: &'a mut VisualTestContext,
}

/// The app's window (cached under its root) with a 60 and a 19 by 9 pane: a chat
/// on `pane-a` when `chat`, a terminal on `pane-b`. `pane-a` is selected and
/// clicked into, as a terminal.
fn open(cx: &mut TestAppContext, chat: bool) -> Open<'_> {
    let lane = FakeLane::default();
    let spawn_lane = lane.clone();
    cx.update(|cx| {
        cx.default_global::<Hub>().spawn = Some(Rc::new(move |_, _| {
            spawn_lane.0.borrow_mut().spawned += 1;
            Some(Box::new(spawn_lane.clone()) as Box<dyn Lane>)
        }));
    });
    let (sender, receiver) = mpsc::sync_channel(256);
    let (root, cx) = cx.add_window_view(|window, cx| {
        let view = cx.new(|cx| {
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
        let content = agent_spinner::window_root(view.clone(), window, cx).into();
        Root { content, view }
    });
    let view = root.read_with(cx, |root, _| root.view.clone());
    cx.simulate_resize(size(px(900.), px(700.)));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.chat.test_source = Some(CatalogSource::Local("/nonexistent/daemon.json".into()));
            stage(view, window, cx);
            if chat {
                view.browser_state.chat_panes.insert(
                    "pane-a".into(),
                    ChatBadge {
                        chat_id: chat_id(),
                        harness: ChatHarness::ClaudeCode,
                    },
                );
            }
            cx.notify();
        })
    });
    tick(&view, cx);
    draw(cx);
    receiver.try_iter().for_each(drop);
    Open {
        view,
        receiver,
        lane,
        cx,
    }
}

fn stage(view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    let frame = Arc::new(FrameData {
        width: 80,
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
            80 * 9
        ],
    });
    let frame = crate::tmux_snapshot::display_frame::DisplayFrame::Legacy(frame);
    view.frame = Some(frame.clone());
    view.browser_state.frame = Some(frame);
    view.browser_state.request = 7;
    view.browser_state.input_ready = true;
    view.browser_state.selected_session = Some("session".into());
    view.browser_state.regions = serde_json::from_str(
        r#"[{"id":"pane-a","left":0,"top":0,"width":60,"height":9},
            {"id":"pane-b","left":61,"top":0,"width":19,"height":9}]"#,
    )
    .unwrap();
    view.browser_state.panes = ["pane-a", "pane-b"]
        .into_iter()
        .map(|id| browser::Choice {
            id: id.into(),
            label: id.into(),
            pane_count: None,
            window_id: Some("window".into()),
            browser_icon: None,
            display_name_source: None,
            window_label: None,
            largest_window: None,
        })
        .collect();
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

fn draw(cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.draw(cx).clear(cx));
}

/// One pass of the window's UI task, as a lane's wake runs it.
fn tick(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|_, cx| view.update(cx, |view, cx| view.tick_chat(cx)));
}

/// What reached any pane's program, as `pane:input`.
fn inputs(receiver: &mpsc::Receiver<browser::Command>) -> Vec<String> {
    receiver
        .try_iter()
        .filter_map(|c| match c {
            browser::Command::Input { id, input, .. }
                if !matches!(input, crate::tmux_snapshot::keys::Input::Resize { .. }) =>
            {
                Some(format!("{id}:{input:?}"))
            }
            _ => None,
        })
        .collect()
}

fn chat_of(view: &Entity<SnapshotView>, cx: &App) -> Entity<ChatPane> {
    let view = view.read(cx);
    let panel = view.panels.get("pane-a").expect("the chat panel is open");
    let panel = panel.as_any().downcast_ref::<ChatPanel>().unwrap();
    panel.body_entity().clone()
}

fn pane(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Entity<ChatPane> {
    cx.update(|_, cx| chat_of(view, cx))
}

fn composer_focused(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> bool {
    let pane = pane(view, cx);
    cx.update(|window, cx| pane.read(cx).field().focus_handle(cx).is_focused(window))
}

fn click_chat(cx: &mut VisualTestContext) {
    let shell = cx.debug_bounds("chat:pane-a").expect("the chat is painted");
    cx.simulate_mouse_down(shell.center(), MouseButton::Left, Modifiers::default());
    cx.simulate_mouse_up(shell.center(), MouseButton::Left, Modifiers::default());
}

/// The live chat on `pane-a`: one message and the start of a reply.
fn live(open: &mut Open<'_>) {
    open.lane.edit(|chat| {
        chat.items = vec![user(1, "hello"), said(2, 1, "Hel")];
        chat.status = Some(status("running"));
        chat.link = ChatLink::Live;
    });
    tick(&open.view, open.cx);
    draw(open.cx);
}

/// A chat pane gets the chat, its agent's mark and its header; the lane is
/// opened for it, and the chat followed.
#[gpui::test]
fn a_chat_pane_paints_the_chat_over_its_placeholder(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    assert!(
        cx.debug_bounds("chat:pane-a").is_some(),
        "the chat is painted"
    );
    assert!(cx.debug_bounds("chat:pane-b").is_none());
    assert_eq!(lane.0.borrow().spawned, 1);
    assert!(lane.0.borrow().chats.contains_key(&chat_id()));
    let icon = view.read_with(cx, |view, _| view.panel_icon("pane-a"));
    assert_eq!(
        icon,
        Some(crate::icons::AgentIcon::from_identity(Some("claude")).path())
    );
    let vm = cx.update(|_, cx| chat_of(&view, cx).read(cx).view_model().clone());
    assert_eq!(vm.title(), "hello");
    assert_eq!(vm.login.as_deref(), Some("Claude API key"));
    assert_eq!(vm.link, Link::Live);
}

/// An older daemon sends no chat badge: the pane is a terminal, keys reach
/// it, and no lane is opened.
#[gpui::test]
fn without_a_badge_the_pane_is_a_terminal(cx: &mut TestAppContext) {
    let Open {
        view,
        receiver,
        lane,
        cx,
    } = open(cx, false);
    assert!(cx.debug_bounds("chat:pane-a").is_none());
    assert!(!view.read_with(cx, |view, _| view.panel_owns_input()));
    cx.simulate_keystrokes("q");
    assert_eq!(inputs(&receiver), ["pane-a:Text(\"q\")"]);
    assert_eq!(lane.0.borrow().spawned, 0, "no chat, no lane");
}

/// Typed in the composer, a message goes to the chat and nothing reaches
/// the placeholder program below it.
#[gpui::test]
fn the_composer_sends_and_the_placeholder_gets_nothing(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open {
        view,
        receiver,
        lane,
        cx,
    } = open;
    click_chat(cx);
    assert!(composer_focused(&view, cx), "a click focuses the composer");
    // Esc on a running turn with an empty composer is Stop.
    cx.simulate_keystrokes("h i space t h e r e enter escape");
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("rm -rf x".into())));
    cx.simulate_keystrokes("cmd-v tab ctrl-c");
    let sent = lane.sent();
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert!(
        matches!(&sent[0], ChatCommand::Prompt { text, .. } if text == "hi there"),
        "{sent:?}"
    );
    assert_eq!(sent[1], ChatCommand::Cancel);
    // The paste went into the draft, which is now Send (a steer), not Stop.
    let draft = cx.update(|_, cx| {
        chat_of(&view, cx)
            .read(cx)
            .field()
            .read(cx)
            .content()
            .to_string()
    });
    assert!(draft.contains("rm -rf x"), "{draft:?}");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

/// #865 review item 4, with the real composer: the selection moves to the
/// terminal pane (a tmux-side change) while the composer keeps the focus.
/// What is typed stays in the composer; nothing reaches either pane.
#[gpui::test]
fn keys_in_the_composer_never_reach_the_pane_selected_after_it(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open {
        view,
        receiver,
        lane,
        cx,
    } = open;
    click_chat(cx);
    view.update(cx, |view, cx| {
        view.browser_state.selected_pane = Some("pane-b".into());
        cx.notify();
    });
    draw(cx);
    assert!(composer_focused(&view, cx), "the composer kept the focus");
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("rm -rf x".into())));
    cx.simulate_keystrokes("l s enter backspace ctrl-c up tab escape cmd-v");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert!(
        lane.sent()
            .iter()
            .any(|c| matches!(c, ChatCommand::Prompt { text, .. } if text == "ls")),
        "the composer still sent its message"
    );
    // The chat closes while its composer has the keyboard: the panel and
    // the composer go, and input waits for a click (#865 round 2), so the
    // next keys reach no pane at all.
    view.update(cx, |view, cx| {
        view.browser_state.chat_panes.clear();
        cx.notify();
    });
    draw(cx);
    assert!(view.read_with(cx, |view, _| view.panels.get("pane-a").is_none()));
    cx.simulate_keystrokes("x enter");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

/// With the terminal's focus on a selected chat pane, typing moves into the
/// composer, and the permission keys answer.
#[gpui::test]
fn typing_on_a_selected_chat_goes_to_its_composer(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open {
        view,
        receiver,
        lane,
        cx,
    } = open;
    assert!(!composer_focused(&view, cx));
    cx.simulate_keystrokes("o k");
    assert!(
        composer_focused(&view, cx),
        "typing moved into the composer"
    );
    let draft = cx.update(|_, cx| {
        chat_of(&view, cx)
            .read(cx)
            .field()
            .read(cx)
            .content()
            .to_string()
    });
    assert_eq!(draft, "ok");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    // A permission waits: from the terminal's focus, Cmd+Return allows it.
    lane.edit(|chat| {
        chat.items.push(waiting(3));
        chat.status = Some(status("waiting"));
    });
    tick(&view, cx);
    draw(cx);
    cx.update(|window, cx| {
        let focus = view.read(cx).terminal_focus.clone();
        focus.focus(window, cx);
    });
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        lane.sent(),
        [ChatCommand::Answer {
            key: herdr_client::tmux_daemon::PermissionKey(1),
            option_id: "yes".into()
        }]
    );
    // Cmd+Backspace from the terminal's focus denies it (decision 2).
    cx.simulate_keystrokes("cmd-backspace");
    assert_eq!(
        lane.sent(),
        [ChatCommand::Answer {
            key: herdr_client::tmux_daemon::PermissionKey(1),
            option_id: "no".into()
        }]
    );
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    // Check again (not installed) starts the agent again.
    pane(&view, cx).update(cx, |_, cx| cx.emit(Event::CheckAgain));
    assert_eq!(lane.sent(), [ChatCommand::Resume]);
}

/// #895 decision 8 and review-886's N2: the card's answers show only while
/// the chat is live; away and opening, neither the keys nor the card answer.
#[gpui::test]
fn answers_wait_for_a_live_chat(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    open.lane.edit(|chat| {
        chat.items.push(waiting(3));
        chat.status = Some(status("waiting"));
    });
    let Open { view, lane, cx, .. } = open;
    click_chat(cx);
    for (state, link, shown) in [
        (LaneState::Down { failures: 2 }, ChatLink::Away, false),
        (LaneState::Live, ChatLink::Opening, false),
        (LaneState::Connecting, ChatLink::Away, false),
        (LaneState::Live, ChatLink::Live, true),
    ] {
        lane.0.borrow_mut().lane = Some(state);
        lane.edit(|chat| chat.link = link);
        tick(&view, cx);
        draw(cx);
        let vm = cx.update(|_, cx| chat_of(&view, cx).read(cx).view_model().clone());
        assert_eq!(vm.answers_shown(), shown, "{state:?} {link:?}");
        assert!(cx.debug_bounds("chat-permission").is_some());
        // Opening and connecting draw a line that says why there are no
        // answers, in their place (review round 3, item 8).
        let held = matches!(state, LaneState::Connecting) || link == ChatLink::Opening;
        let held_line = cx.debug_bounds("chat-permission-held").is_some();
        assert_eq!(held_line, held, "{state:?} {link:?}");
        cx.simulate_keystrokes("cmd-enter");
        let answered = lane
            .sent()
            .iter()
            .any(|c| matches!(c, ChatCommand::Answer { .. }));
        assert_eq!(answered, shown, "{state:?} {link:?}");
    }
    // Away shows the banner with the attempt; Retry now opens a new lane.
    lane.0.borrow_mut().lane = Some(LaneState::Down { failures: 2 });
    tick(&view, cx);
    draw(cx);
    assert!(cx.debug_bounds("chat-away-banner").is_some());
    let spawned = lane.0.borrow().spawned;
    pane(&view, cx).update(cx, |_, cx| cx.emit(Event::RetryNow));
    tick(&view, cx);
    assert_eq!(lane.0.borrow().spawned, spawned + 1);
}

/// A streamed token renders its row and nothing else: not the other rows,
/// and not the terminal canvas beside the chat.
#[gpui::test]
fn a_streamed_token_renders_its_row_and_not_the_terminal(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    draw(cx);
    let chat = pane(&view, cx);
    let rows = |cx: &mut VisualTestContext| -> Vec<usize> {
        cx.update(|_, cx| {
            let rows = chat.read(cx).rows().to_vec();
            rows.iter().map(|row| row.read(cx).renders).collect()
        })
    };
    for (revision, text) in [(2, "Hello"), (3, "Hello wor"), (4, "Hello world")] {
        // A terminal frame between tokens replays the chat, its rows inside
        // it. The owner's crash (1 Dec): the next token then replayed a row
        // from the frame before, which the window no longer held.
        view.update(cx, |view, cx| {
            view.frame = view.frame.clone();
            cx.notify();
        });
        draw(cx);
        let (terminal, before) = (terminal_render::renders(), rows(cx));
        lane.edit(|chat| chat.items[1] = said(2, revision, text));
        tick(&view, cx);
        draw(cx);
        let after = rows(cx);
        assert_eq!(after[0], before[0], "the user's row rendered for {text:?}");
        assert!(
            after[1] > before[1],
            "the live row did not render for {text:?}"
        );
        assert_eq!(
            terminal_render::renders(),
            terminal,
            "the terminal drew for {text:?}"
        );
        let vm = cx.update(|_, cx| chat.read(cx).view_model().clone());
        assert_eq!(
            vm.items.last(),
            Some(&Item::Assistant {
                markdown: text.into(),
                streaming: true
            })
        );
    }
}

/// The window opens a lane only while one of its panes follows a chat, and
/// drops it when the last one goes.
#[gpui::test]
fn a_lane_is_kept_only_while_a_chat_is_followed(cx: &mut TestAppContext) {
    let lane = FakeLane::default();
    let spawn_lane = lane.clone();
    let spawn: conn::Spawn = Rc::new(move |_, _| {
        spawn_lane.0.borrow_mut().spawned += 1;
        Some(Box::new(spawn_lane.clone()) as Box<dyn Lane>)
    });
    let mut chats = conn::Conn::new(spawn);
    let source = || Some(CatalogSource::Local("/nonexistent/daemon.json".into()));
    let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
    chats.sync(source(), Machine::this_mac(), wake.clone());
    assert_eq!(lane.0.borrow().spawned, 0, "a lane with no chat to follow");
    assert_eq!(chats.lane_state(), None);
    cx.update(|cx| {
        let theme = crate::tmux_snapshot::design::palette(&Theme::default());
        cx.set_global(theme);
    });
    let (pane, _) = cx.add_window_view(|_, cx| ChatPane::new(opening(), cx));
    chats.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    chats.sync(source(), Machine::this_mac(), wake.clone());
    assert_eq!(lane.0.borrow().spawned, 1);
    assert!(lane.0.borrow().chats.contains_key(&chat_id()));
    chats.unfollow(pane.entity_id());
    assert_eq!(chats.follows(), 0);
    chats.sync(source(), Machine::this_mac(), wake);
    assert_eq!(chats.lane_state(), None, "the last chat went, and its lane");
}

/// Review item 3: while the lane connects, the composer sends nothing and
/// keeps the draft; and a message the lane refuses after all (it dropped
/// between the frame and the send) comes back to the composer, which says
/// it was not sent.
#[gpui::test]
fn a_message_is_never_lost_to_a_lane_that_is_not_live(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    click_chat(cx);
    lane.0.borrow_mut().lane = Some(LaneState::Connecting);
    tick(&view, cx);
    draw(cx);
    let vm = cx.update(|_, cx| chat_of(&view, cx).read(cx).view_model().clone());
    assert_eq!(vm.link, Link::Connecting);
    assert!(
        vm.placeholder().starts_with("Connecting to This Mac"),
        "{}",
        vm.placeholder()
    );
    cx.simulate_keystrokes("h i enter");
    assert_eq!(lane.sent(), Vec::<ChatCommand>::new());
    let draft = |cx: &mut VisualTestContext| {
        cx.update(|_, cx| {
            chat_of(&view, cx)
                .read(cx)
                .field()
                .read(cx)
                .content()
                .to_string()
        })
    };
    assert_eq!(draft(cx), "hi", "the draft was kept");
    // Live again, but the send is refused: the message comes back.
    lane.0.borrow_mut().lane = Some(LaneState::Live);
    lane.0.borrow_mut().refuse = true;
    tick(&view, cx);
    draw(cx);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(draft(cx), "hi", "the refused message came back");
    let unsent = cx.update(|_, cx| chat_of(&view, cx).read(cx).shows_unsent(cx));
    assert!(unsent, "the composer says it was not sent");
    // It goes out once the lane takes it.
    lane.0.borrow_mut().refuse = false;
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert!(matches!(lane.sent().as_slice(), [ChatCommand::Prompt { text, .. }] if text == "hi"),);
    assert_eq!(draft(cx), "");
}

/// Review item 2: a refused subscription keeps what the store had, a
/// waiting permission included, but nothing can answer it.
#[gpui::test]
fn a_refused_chat_shows_its_permission_without_answers(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    open.lane.edit(|chat| {
        chat.items.push(waiting(3));
        chat.status = Some(status("waiting"));
    });
    let Open { view, lane, cx, .. } = open;
    click_chat(cx);
    for refused in [ChatLink::UnknownChat, ChatLink::TooMany] {
        lane.edit(|chat| chat.link = refused);
        tick(&view, cx);
        draw(cx);
        let vm = cx.update(|_, cx| chat_of(&view, cx).read(cx).view_model().clone());
        assert!(!vm.answers_shown(), "{refused:?}");
        assert!(
            cx.debug_bounds("chat-permission-held").is_some(),
            "{refused:?}"
        );
        cx.simulate_keystrokes("cmd-enter");
        assert_eq!(lane.sent(), Vec::<ChatCommand>::new(), "{refused:?}");
    }
}

/// Review item 4: a closed window takes its chats, and its lane, with it.
#[gpui::test]
fn a_closed_window_closes_its_lane(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open {
        view,
        receiver,
        lane,
        cx,
    } = open;
    drop((view, receiver));
    assert_eq!(cx.update(|_, cx| Hub::windows(cx)), 1);
    // The test and the hub's spawner hold the fake lane, and so does the
    // window's open lane.
    let held = Rc::strong_count(&lane.0);
    assert_eq!(held, 3, "the window holds the lane");
    cx.update(|window, _| window.remove_window());
    let app: &mut TestAppContext = cx;
    app.run_until_parked();
    assert_eq!(app.update(|cx| Hub::windows(cx)), 0);
    assert_eq!(Rc::strong_count(&lane.0), 2, "the lane outlived its window");
}

/// Review item 5 (c), (d): a pane whose badge names another chat follows
/// that one and lets go of the old; on Home, or when the window stops
/// browsing, the lane closes.
#[gpui::test]
fn the_lane_follows_what_the_window_shows(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    let other = ChatId::try_from("chat_window0002".to_owned()).unwrap();
    view.update(cx, |view, cx| {
        view.browser_state.chat_panes.insert(
            "pane-a".into(),
            ChatBadge {
                chat_id: other.clone(),
                harness: ChatHarness::ClaudeCode,
            },
        );
        cx.notify();
    });
    draw(cx);
    tick(&view, cx);
    let chats: Vec<ChatId> = lane.0.borrow().chats.keys().cloned().collect();
    assert_eq!(chats, [other], "the old chat is still followed");
    let lane_state = |cx: &mut VisualTestContext| {
        cx.update(|_, cx| {
            let conn = Hub::conn(&view.downgrade(), cx);
            conn.borrow().lane_state()
        })
    };
    assert_eq!(lane_state(cx), Some(LaneState::Live));
    view.update(cx, |view, _| {
        view.browser_state.surface = browser::Surface::Home
    });
    tick(&view, cx);
    assert_eq!(lane_state(cx), None, "Home kept the lane");
    view.update(cx, |view, _| {
        view.browser_state.surface = browser::Surface::Workspace
    });
    tick(&view, cx);
    assert_eq!(lane_state(cx), Some(LaneState::Live));
    view.update(cx, |view, _| view.browsing = false);
    tick(&view, cx);
    assert_eq!(
        lane_state(cx),
        None,
        "a window that stopped browsing kept the lane"
    );
}

/// Review item 5 (a), (b): a window that moves to another machine drops the
/// old machine's lane and follows its chats on the new one; a chat opened
/// while the lane is up subscribes at once.
#[gpui::test]
fn a_lane_belongs_to_one_machine_and_takes_new_chats(cx: &mut TestAppContext) {
    let lanes: Rc<RefCell<Vec<FakeLane>>> = Rc::default();
    let made = lanes.clone();
    let spawn: conn::Spawn = Rc::new(move |_, _| {
        let lane = FakeLane::default();
        made.borrow_mut().push(lane.clone());
        Some(Box::new(lane) as Box<dyn Lane>)
    });
    let mut chats = conn::Conn::new(spawn);
    let source = |path: &str| Some(CatalogSource::Local(path.into()));
    let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {});
    cx.update(|cx| cx.set_global(crate::tmux_snapshot::design::palette(&Theme::default())));
    let (first, cx) = cx.add_window_view(|_, cx| ChatPane::new(opening(), cx));
    let second = cx.new(|cx| ChatPane::new(opening(), cx));
    chats.follow(chat_id(), ChatHarness::ClaudeCode, &first);
    chats.sync(source("/a/daemon.json"), Machine::this_mac(), wake.clone());
    assert_eq!(lanes.borrow().len(), 1);
    let other = ChatId::try_from("chat_window0002".to_owned()).unwrap();
    chats.follow(other.clone(), ChatHarness::ClaudeCode, &second);
    assert!(
        lanes.borrow()[0].0.borrow().chats.contains_key(&other),
        "a chat opened on a live lane did not subscribe"
    );
    chats.sync(source("/b/daemon.json"), Machine::this_mac(), wake);
    let lanes = lanes.borrow();
    assert_eq!(lanes.len(), 2, "no lane to the new machine");
    assert_eq!(
        Rc::strong_count(&lanes[0].0),
        1,
        "the old machine's lane was kept"
    );
    let followed: Vec<ChatId> = lanes[1].0.borrow().chats.keys().cloned().collect();
    assert_eq!(followed, [chat_id(), other]);
}

/// A terminal frame of `lines` lines of text, 80 by 9.
fn text_frame(lines: usize) -> crate::tmux_snapshot::display_frame::DisplayFrame {
    let mut cells = Vec::new();
    for y in 0..9 {
        for x in 0..80 {
            let symbol = match y < lines {
                true => char::from(b'a' + ((x * 7 + y * 3) % 26) as u8).to_string(),
                false => " ".into(),
            };
            cells.push(CellData {
                symbol,
                fg: (x % 7) as u32,
                bg: 0,
                modifier: 0,
                skip: false,
                hyperlink: None,
            });
        }
    }
    crate::tmux_snapshot::display_frame::DisplayFrame::Legacy(Arc::new(FrameData {
        width: 80,
        height: 9,
        cursor: None,
        hyperlinks: vec![],
        graphics: vec![],
        cells,
    }))
}

/// The owner's crash on its own path (review-895 N9, the reviewer's probe
/// RP7): rows in the transcript's list, inside the chat pane, inside the
/// window. The terminal beside the chat draws less between two tokens, so
/// the frame that replays the chat is shorter than the one before.
#[gpui::test]
fn tokens_between_terminal_frames_that_shrink_replay_the_rows_in_place(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    lane.edit(|chat| {
        chat.items = (1..=12)
            .flat_map(|n| {
                [
                    user(2 * n - 1, &format!("question {n}")),
                    said(2 * n, 1, &format!("answer {n} with some words")),
                ]
            })
            .collect();
    });
    tick(&view, cx);
    draw(cx);
    let terminal = |view: &Entity<SnapshotView>, lines: usize, cx: &mut VisualTestContext| {
        view.update(cx, |view, cx| {
            let frame = text_frame(lines);
            view.frame = Some(frame.clone());
            view.browser_state.frame = Some(frame);
            view.painted_frame = view.frame.clone();
            cx.notify();
        });
        draw(cx);
    };
    for round in 0..4u64 {
        terminal(&view, 9, cx);
        terminal(&view, (round % 2) as usize, cx);
        let text = format!("answer 12 with some words {round} more");
        lane.edit(|chat| {
            let last = chat.items.len() - 1;
            chat.items[last] = said(24, 2 + round, &text);
        });
        tick(&view, cx);
        draw(cx);
        pane(&view, cx).update(cx, |_, cx| cx.notify());
        draw(cx);
        let vm = cx.update(|_, cx| chat_of(&view, cx).read(cx).view_model().clone());
        assert!(
            matches!(vm.items.last(), Some(Item::Assistant { markdown, .. }) if *markdown == text)
        );
    }
}

/// #925: the chat's background is its card's, as the terminal's card layer
/// paints it: the focused fill while its pane is selected, the resting fill
/// when the terminal beside it is. Moving the focus draws the chat pane
/// again, but none of its rows.
#[gpui::test]
fn the_chat_background_follows_the_pane_focus_like_a_terminal(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    // A waiting permission: its card's body shows the pane's background.
    open.lane.edit(|chat| {
        chat.items.push(waiting(3));
        chat.status = Some(status("waiting"));
    });
    tick(&open.view, open.cx);
    draw(open.cx);
    let Open { view, cx, .. } = open;
    let fills = view.read_with(cx, |view, _| {
        crate::tmux_snapshot::pane_cards::render::CardFills::of(&view.theme())
    });
    assert_ne!(
        fills.focused, fills.rest,
        "the default theme has a resting fill"
    );
    let chat = pane(&view, cx);
    let fill = |cx: &mut VisualTestContext| cx.update(|_, cx| chat.read(cx).fill());
    let rows = |cx: &mut VisualTestContext| -> Vec<usize> {
        cx.update(|_, cx| {
            let rows = chat.read(cx).rows().to_vec();
            rows.iter().map(|row| row.read(cx).renders).collect()
        })
    };
    // pane-a, the chat, is selected: the focused fill, as the terminal's
    // card would have.
    assert_eq!(fill(cx), Some(fills.focused));
    let terminal_fill = |pane: &str, cx: &mut VisualTestContext| {
        view.read_with(cx, |view, _| {
            pane_panel::card_fill(pane, &view.browser_state, &view.theme())
        })
    };
    assert_eq!(terminal_fill("pane-a", cx), fills.focused);
    for (selected, chat_fill) in [("pane-b", fills.rest), ("pane-a", fills.focused)] {
        let (before, pane_before) = (rows(cx), cx.update(|_, cx| chat.read(cx).renders));
        view.update(cx, |view, cx| {
            view.browser_state.selected_pane = Some(selected.into());
            cx.notify();
        });
        draw(cx);
        assert_eq!(fill(cx), Some(chat_fill), "{selected} selected");
        let painted = cx.update(|_, cx| chat.read(cx).painted);
        assert_eq!(
            painted,
            Some(chat_fill),
            "{selected} selected: the painted background"
        );
        assert_eq!(
            terminal_fill("pane-a", cx),
            chat_fill,
            "{selected} selected"
        );
        // The permission card's body (review item 1).
        let body = crate::chat_kit::permission::BODY_FILL.with(std::cell::Cell::get);
        assert_eq!(
            body,
            Some(chat_fill),
            "{selected} selected: the card's body"
        );
        // The fill the terminal's card layer itself painted for pane-a (N1).
        let card = crate::tmux_snapshot::pane_cards::render::painted::fills()
            .into_iter()
            .find(|(pane, _)| pane == "pane-a")
            .map(|(_, fill)| fill);
        assert_eq!(card, Some(chat_fill), "{selected} selected: the card layer");
        assert_eq!(rows(cx), before, "a row drew for the focus change");
        let drawn = cx.update(|_, cx| chat.read(cx).renders) - pane_before;
        assert_eq!(
            drawn, 1,
            "the chat pane drew {drawn} times for the focus change"
        );
    }
}

/// #865's rule, with #925's fill (review item 3): a terminal frame does not
/// draw the chat pane, also now that the pane takes its card's fill.
#[gpui::test]
fn terminal_frames_do_not_draw_the_chat(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, cx, .. } = open;
    let chat = pane(&view, cx);
    draw(cx);
    let before = cx.update(|_, cx| chat.read(cx).renders);
    for _ in 0..3 {
        view.update(cx, |view, cx| {
            view.frame = view.frame.clone();
            cx.notify();
        });
        draw(cx);
    }
    let after = cx.update(|_, cx| chat.read(cx).renders);
    assert_eq!(after, before, "terminal frames drew the chat");
}

/// #925 for the reader (review item 2): the reader paints no background of
/// its own, so its panel's shell is its background. It rests while another
/// pane is selected and takes the focused fill when selected, as the card
/// layer paints that pane.
#[gpui::test]
fn a_reader_rests_on_its_card_fill(cx: &mut TestAppContext) {
    let Open { view, cx, .. } = open(cx, false);
    view.update(cx, |view, cx| {
        view.browser_state
            .reader_panes
            .insert("pane-b".into(), "notes.md".into());
        view.browser_state.readers.insert(
            "pane-b".into(),
            Arc::new(crate::tmux_snapshot::reader::Published {
                name: "notes.md".into(),
                folder: "docs".into(),
                status: crate::tmux_snapshot::reader::Status::Ready,
                doc: Some(Arc::new(bezel_markdown::parse("# Notes\n\nA line."))),
                lossy: false,
                generation: 1,
            }),
        );
        cx.notify();
    });
    draw(cx);
    let fills = view.read_with(cx, |view, _| {
        crate::tmux_snapshot::pane_cards::render::CardFills::of(&view.theme())
    });
    for (selected, fill) in [("pane-a", fills.rest), ("pane-b", fills.focused)] {
        view.update(cx, |view, cx| {
            view.browser_state.selected_pane = Some(selected.into());
            cx.notify();
        });
        draw(cx);
        let shell = pane_panel::SHELL_FILLS.with(|fills| fills.borrow().get("pane-b").copied());
        assert_eq!(shell, Some(fill), "{selected} selected: the reader's shell");
        let card = crate::tmux_snapshot::pane_cards::render::painted::fills()
            .into_iter()
            .find(|(pane, _)| pane == "pane-b")
            .map(|(_, fill)| fill);
        assert_eq!(card, Some(fill), "{selected} selected: the card layer");
    }
}
