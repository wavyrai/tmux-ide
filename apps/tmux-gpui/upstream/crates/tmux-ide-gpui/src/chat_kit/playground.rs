//! Dev-only: the chat kit in a real window, driven by a simulated chat on a
//! timer. Built only with the `chat-playground` feature; run through
//! `examples/chat_playground.rs`. It talks to the pane as S5 will: a
//! [`ViewModel`] in, [`Event`]s out.
use super::{
    fixtures,
    model::*,
    pane::{ChatPane, Event},
    style,
};
use crate::fonts::StyledFont;
use crate::typography::{self, Typeset as _};
use bezel_theme::Theme;
use gpui::{prelude::*, *};
use std::{collections::VecDeque, time::Duration};

const TICK: Duration = Duration::from_millis(70);
const CONTEXT: &str = "ChatPlayground";

actions!(
    chat_playground,
    [
        Live, State1, State2, State3, State4, State5, State6, Restart
    ]
);

/// Opens the playground window and runs until it closes.
#[doc(hidden)]
pub fn run_chat_playground() {
    let application = Application::with_platform(gpui_platform::current_platform(false))
        .with_assets(crate::icons::Icons);
    application.run(|cx| {
        bezel_theme::set_current_appearance(bezel_theme::Appearance::Dark);
        style::install_theme(cx);
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);
        cx.on_action(|_: &Quit, cx| cx.quit());
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let bounds = Bounds::centered(None, size(px(900.), px(820.)), cx);
        let opened = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions {
                    title: Some("Chat playground".into()),
                    ..Default::default()
                }),
                window_min_size: Some(size(px(420.), px(480.))),
                ..Default::default()
            },
            |window, cx| cx.new(|cx| Playground::new(window, cx)),
        );
        match opened {
            Ok(handle) => {
                let _ = handle.update(cx, |playground, window, cx| {
                    playground.focus_composer(window, cx);
                });
                cx.activate(true);
            }
            Err(error) => {
                eprintln!("chat playground: could not open a window: {error}");
                cx.quit();
            }
        }
    });
}

/// The window's keys, once per app.
fn bind_keys(cx: &mut App) {
    struct Bound;
    impl Global for Bound {}
    if cx.has_global::<Bound>() {
        return;
    }
    cx.bind_keys([
        KeyBinding::new("cmd-0", Live, Some(CONTEXT)),
        KeyBinding::new("cmd-1", State1, Some(CONTEXT)),
        KeyBinding::new("cmd-2", State2, Some(CONTEXT)),
        KeyBinding::new("cmd-3", State3, Some(CONTEXT)),
        KeyBinding::new("cmd-4", State4, Some(CONTEXT)),
        KeyBinding::new("cmd-5", State5, Some(CONTEXT)),
        KeyBinding::new("cmd-6", State6, Some(CONTEXT)),
        KeyBinding::new("cmd-r", Restart, Some(CONTEXT)),
    ]);
    cx.set_global(Bound);
}

actions!(chat_playground_app, [Quit]);

/// What the simulated agent does next, one per tick.
#[derive(Clone)]
enum Act {
    /// A new item, at the end of the transcript.
    Push(Item),
    /// One token onto the streaming reply.
    Token(String),
    /// The streaming reply is done.
    EndReply,
    /// The live tool call's figure.
    Progress(String),
    /// The live tool call finished, with a diff when it was an edit.
    ToolDone(Option<String>, Option<Diff>),
    /// The agent asks; the script waits for the answer.
    Ask(Permission),
    /// The turn is over.
    Idle,
    /// A few ticks of nothing.
    Pause(u8),
}

struct Playground {
    pane: Entity<ChatPane>,
    vm: ViewModel,
    script: VecDeque<Act>,
    /// Which state the window shows: 0 is the live demo, 1 to 6 the mockup's.
    state: usize,
    /// Prompts sent so far, for varied replies.
    turns: usize,
    /// Keys go here when the pane has no composer (not installed).
    focus: FocusHandle,
    _events: Subscription,
    _ticker: Task<()>,
}

impl Playground {
    fn new(_: &mut Window, cx: &mut Context<Self>) -> Self {
        bind_keys(cx);
        let vm = live_start();
        let pane = cx.new(|cx| ChatPane::new(vm.clone(), cx));
        let events = cx.subscribe(&pane, |playground, _, event: &Event, cx| {
            playground.on_event(event.clone(), cx);
        });
        let ticker = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                if this
                    .update(cx, |playground, cx| playground.tick(cx))
                    .is_err()
                {
                    break;
                }
            }
        });
        let mut playground = Self {
            pane,
            vm,
            script: VecDeque::new(),
            state: 0,
            turns: 0,
            focus: cx.focus_handle(),
            _events: events,
            _ticker: ticker,
        };
        playground.prompt(
            "The reconnect test flakes about one run in ten. Find out why and fix it.",
            false,
        );
        playground
    }

    /// The composer takes the keys; with none showing, the window does, so
    /// the state keys keep working.
    fn focus_composer(&self, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.vm.install, Install::Missing(_)) {
            window.focus(&self.focus, cx);
            return;
        }
        let field = self.pane.read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    }

    fn publish(&mut self, cx: &mut Context<Self>) {
        let vm = self.vm.clone();
        self.pane.update(cx, |pane, cx| pane.set_view_model(vm, cx));
    }

    fn show(&mut self, state: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.state = state;
        self.script.clear();
        match state {
            0 => {
                self.vm = live_start();
                self.prompt(
                    "Run the chat lane tests and tell me which ones are slow.",
                    false,
                );
            }
            6 => {
                // Home and the sidebar are S6's; the pane shows a fresh chat.
                self.vm = ViewModel {
                    items: Vec::new(),
                    title: None,
                    turn: Turn::Idle,
                    ..live_start()
                };
            }
            n => self.vm = fixtures::state(n),
        }
        self.publish(cx);
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// One tick of the simulated agent.
    fn tick(&mut self, cx: &mut Context<Self>) {
        if self.vm.permission.is_some() || self.vm.away() {
            return;
        }
        let Some(act) = self.script.pop_front() else {
            return;
        };
        match act {
            Act::Token(token) => {
                if let Some(at) = self.streaming() {
                    if let Item::Assistant { markdown, .. } = &mut self.vm.items[at] {
                        markdown.push_str(&token);
                    }
                    self.pane
                        .update(cx, |pane, cx| pane.append_text(at, &token, cx));
                }
                return;
            }
            Act::Push(item) => self.vm.items.push(item),
            Act::EndReply => {
                if let Some(at) = self.streaming()
                    && let Item::Assistant { streaming, .. } = &mut self.vm.items[at]
                {
                    *streaming = false;
                }
            }
            Act::Progress(figure) => {
                if let Some(step) = self.live_step() {
                    step.detail = Some(figure);
                }
            }
            Act::ToolDone(figure, diff) => {
                if let Some(step) = self.live_step() {
                    step.status = StepStatus::Done;
                    step.detail = figure;
                    step.diff = diff;
                }
            }
            Act::Ask(permission) => self.vm.permission = Some(permission),
            Act::Idle => self.vm.turn = Turn::Idle,
            Act::Pause(0) => {}
            Act::Pause(n) => {
                self.script.push_front(Act::Pause(n - 1));
                return;
            }
        }
        self.publish(cx);
    }

    fn streaming(&self) -> Option<usize> {
        self.vm.items.iter().rposition(|item| {
            matches!(
                item,
                Item::Assistant {
                    streaming: true,
                    ..
                }
            )
        })
    }

    fn live_step(&mut self) -> Option<&mut Step> {
        self.vm.items.iter_mut().rev().find_map(|item| match item {
            Item::Tools { steps } => steps
                .iter_mut()
                .find(|step| step.status == StepStatus::Running),
            _ => None,
        })
    }

    /// Ends whatever is under way: the reply stops streaming and a running
    /// call is marked stopped.
    fn cut(&mut self) {
        self.script.clear();
        if let Some(at) = self.streaming()
            && let Item::Assistant { streaming, .. } = &mut self.vm.items[at]
        {
            *streaming = false;
        }
        if let Some(step) = self.live_step() {
            step.status = StepStatus::Stopped;
            step.detail = Some("stopped".into());
        }
    }

    /// A user message and the agent's turn after it.
    fn prompt(&mut self, text: &str, images: bool) {
        self.turns += 1;
        self.vm.items.push(Item::User {
            text: text.into(),
            images: images
                .then(|| ImageRef {
                    name: "pasted.png".into(),
                    path: None,
                })
                .into_iter()
                .collect(),
        });
        self.vm.turn = Turn::Running;
        self.script.extend(turn_script(self.turns));
    }

    fn on_event(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Send { text, images, kind } => {
                match kind {
                    SendKind::Steer => {
                        self.cut();
                        self.vm.items.push(Item::Notice(Notice::Text(
                            "Steered · the turn restarts with your message".into(),
                        )));
                    }
                    SendKind::DenyAndRedirect => {
                        self.vm.permission = None;
                        self.cut();
                        self.vm.items.push(Item::Notice(Notice::Text(
                            "Denied · redirected with your message".into(),
                        )));
                    }
                    SendKind::Resume => {
                        self.vm.items.push(Item::Notice(Notice::Resumed));
                    }
                    SendKind::Prompt => {}
                }
                let text = match text.trim() {
                    "" => "(a picture)".to_owned(),
                    text => text.to_owned(),
                };
                self.prompt(&text, !images.is_empty());
            }
            Event::Stop => {
                self.cut();
                self.vm.turn = Turn::Idle;
                self.vm
                    .items
                    .push(Item::Notice(Notice::Text("Stopped".into())));
            }
            Event::Resume => {
                self.vm.items.push(Item::Notice(Notice::Resumed));
                self.vm.turn = Turn::Running;
                self.script.extend(resume_script());
            }
            Event::Answer(_, answer) => self.answer(answer),
            Event::RetryNow => {
                self.vm.link = Link::Live;
                self.vm
                    .items
                    .push(Item::Notice(Notice::Text("spark is back".into())));
            }
            Event::CheckAgain => {
                self.vm = ViewModel {
                    agent: Agent::codex(),
                    login: Some("ChatGPT Plus subscription".into()),
                    machine: Machine {
                        name: "spark".into(),
                        local: false,
                    },
                    ..live_start()
                };
                self.prompt("Hello from spark.", false);
            }
            Event::OpenAgentSetup | Event::OpenSetupGuide | Event::PickImages => {
                eprintln!("chat playground: {event:?} (S5 opens it)");
                return;
            }
        }
        self.publish(cx);
    }

    fn answer(&mut self, answer: Answer) {
        let Some(permission) = self.vm.permission.take() else {
            return;
        };
        let allowed = !matches!(answer, Answer::Deny);
        let note = match &answer {
            Answer::Allow => "Allowed once".to_owned(),
            Answer::AllowAlways => permission.always.clone().unwrap_or("Allowed always".into()),
            Answer::Deny => "Denied".to_owned(),
            Answer::Option(id) => format!("Answered: {id}"),
        };
        self.vm.items.push(Item::Notice(Notice::Text(note)));
        self.script.clear();
        match allowed {
            true => self.script.extend(after_allow(&permission.body)),
            false => self.script.extend(after_deny()),
        }
    }

    /// Simulates a daemon restart mid-turn: the turn ends with the notice,
    /// and the composer offers Resume.
    fn restart(&mut self, cx: &mut Context<Self>) {
        self.cut();
        self.vm.permission = None;
        self.vm.items.push(Item::Notice(Notice::DaemonRestarted));
        self.vm.turn = Turn::Interrupted;
        self.publish(cx);
    }
}

fn live_start() -> ViewModel {
    ViewModel {
        title: None,
        items: Vec::new(),
        turn: Turn::Idle,
        permission: None,
        usage: Some(24),
        ..fixtures::state(1)
    }
}

fn words(text: &str) -> impl Iterator<Item = Act> + '_ {
    text.split_inclusive(' ').map(|w| Act::Token(w.to_owned()))
}

fn reply(text: &str) -> Vec<Act> {
    let mut acts = vec![Act::Push(Item::Assistant {
        markdown: String::new(),
        streaming: true,
    })];
    acts.extend(words(text));
    acts.push(Act::EndReply);
    acts
}

fn running(kind: ToolKind, verb: &str, subject: &str) -> Act {
    Act::Push(Item::Tools {
        steps: vec![Step {
            kind,
            verb: verb.into(),
            subject: subject.into(),
            detail: None,
            status: StepStatus::Running,
            diff: None,
        }],
    })
}

fn diff() -> Diff {
    use DiffLine::*;
    Diff {
        open: true,
        lines: vec![
            Hunk("@@ -41,6 +41,8 @@ describe(\"resubscribe\")".into()),
            Context(41, "    await link.drop();".into()),
            Context(42, "    await link.restore();".into()),
            Removed(43, "    expect(viewer.items()).toEqual(expected);".into()),
            Added(43, "    await viewer.until(\"synchronized\");".into()),
            Added(
                44,
                "    expect(viewer.lastSeq()).toBe(daemon.seq());".into(),
            ),
            Added(45, "    expect(viewer.items()).toEqual(expected);".into()),
            Context(46, "  });".into()),
        ],
    }
}

/// A turn: a reply streams, a search, an edit that lands with its diff, a
/// second reply, then a permission to run the tests.
fn turn_script(turn: usize) -> Vec<Act> {
    let mut acts = vec![Act::Pause(4)];
    acts.extend(reply(match turn % 2 {
        1 => "I'll look at how the test waits for the link to come back. The check probably runs before the missed events arrive.",
        _ => "Got it. Let me look at that again with your note in mind, starting from the lane's resubscribe path.",
    }));
    acts.push(running(
        ToolKind::Search,
        "Search",
        "until(\"synchronized\")",
    ));
    acts.push(Act::Pause(10));
    acts.push(Act::ToolDone(Some("3 matches".into()), None));
    acts.push(running(
        ToolKind::Edit,
        "Edit",
        "packages/daemon/src/chat/lane.test.ts",
    ));
    acts.push(Act::Pause(12));
    acts.push(Act::ToolDone(None, Some(diff())));
    acts.extend(reply(
        "The test now waits for `synchronized` before it checks the transcript. I'd like to run it 20 times to be sure.",
    ));
    acts.push(Act::Pause(6));
    acts.push(Act::Ask(Permission {
        key: Default::default(),
        title: "Claude Code wants to run a command".into(),
        body: "npm test -- reconnect --repeat 20".into(),
        context: Some("in ~/Developer/tmux-ide".into()),
        always: Some("Yes, and don't ask again for npm test commands".into()),
        more: vec![PermissionOption {
            id: "allow_session".into(),
            label: "Allow for this session".into(),
            lasting: false,
        }],
        waiting: Some("waiting".into()),
    }));
    acts
}

fn after_allow(command: &str) -> Vec<Act> {
    let mut acts = vec![running(ToolKind::Execute, "Run", command)];
    for n in [4, 8, 12, 16] {
        acts.push(Act::Pause(5));
        acts.push(Act::Progress(format!("{n} of 20 runs")));
    }
    acts.push(Act::Pause(5));
    acts.push(Act::ToolDone(Some("20 of 20 passed".into()), None));
    acts.extend(reply(
        "Fixed. 20 runs out of 20 pass: the test waited for the wrong moment, not the code.",
    ));
    acts.push(Act::Idle);
    acts
}

fn after_deny() -> Vec<Act> {
    let mut acts =
        reply("Okay, I won't run it. The change is in place; run the tests when it suits you.");
    acts.push(Act::Idle);
    acts
}

fn resume_script() -> Vec<Act> {
    let mut acts = vec![Act::Pause(4)];
    acts.extend(reply(
        "Picking up where the restart cut in: the edit is saved, so the next step is the test run.",
    ));
    acts.push(Act::Idle);
    acts
}

impl Render for Playground {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = style::theme(cx);
        let font = crate::config::Config::default().ui;
        let tab =
            |label: &'static str, state: usize, theme: &Theme| {
                let on = self.state == state;
                div()
                    .id(("chat-playground-state", state))
                    .h(px(24.))
                    .px(px(crate::lattice::GAP))
                    .flex()
                    .items_center()
                    .rounded(px(6.))
                    .typeset(typography::SMALL)
                    .cursor_pointer()
                    .text_color(if on { theme.text } else { theme.text_muted })
                    .when(on, |t| t.bg(theme.element_active))
                    .hover(|t| t.bg(theme.element_hover))
                    .on_click(cx.listener(move |playground, _, window, cx| {
                        playground.show(state, window, cx)
                    }))
                    .child(label)
            };
        let bar = div()
            .flex_none()
            .h(px(36.))
            .px(px(crate::lattice::GAP))
            .flex()
            .items_center()
            .gap(px(crate::lattice::NUDGE))
            .border_b_1()
            .border_color(theme.border)
            .child(tab("Live demo", 0, &theme))
            .children(
                [
                    "1 Streaming",
                    "2 Permission",
                    "3 Diff",
                    "4 Reconnecting",
                    "5 Not installed",
                    "6 New chat",
                ]
                .into_iter()
                .enumerate()
                .map(|(at, label)| tab(label, at + 1, &theme)),
            )
            .child(div().flex_1())
            .child(
                style::button(
                    "chat-playground-restart",
                    style::Button::Plain,
                    "Daemon restart",
                    &theme,
                )
                .on_click(cx.listener(|playground, _, _, cx| playground.restart(cx))),
            );
        let hint = div()
            .flex_none()
            .px(px(crate::lattice::INSET))
            .py(px(crate::lattice::TIGHT))
            .typeset(typography::SMALL)
            .text_color(theme.text_faint)
            .child(
                "⌘0 live demo · ⌘1–⌘6 mockup states · ⌘R daemon restart · type during a reply to steer · \
                 narrow the window below 620 px to fold the header row",
            );
        div()
            .key_context(CONTEXT)
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .text_font(&font)
            .typeset(typography::LABEL)
            .text_color(theme.text)
            .on_action(cx.listener(|p, _: &Live, w, cx| p.show(0, w, cx)))
            .on_action(cx.listener(|p, _: &State1, w, cx| p.show(1, w, cx)))
            .on_action(cx.listener(|p, _: &State2, w, cx| p.show(2, w, cx)))
            .on_action(cx.listener(|p, _: &State3, w, cx| p.show(3, w, cx)))
            .on_action(cx.listener(|p, _: &State4, w, cx| p.show(4, w, cx)))
            .on_action(cx.listener(|p, _: &State5, w, cx| p.show(5, w, cx)))
            .on_action(cx.listener(|p, _: &State6, w, cx| p.show(6, w, cx)))
            .on_action(cx.listener(|p, _: &Restart, _, cx| p.restart(cx)))
            .child(bar)
            .child(hint)
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .m(px(crate::lattice::GAP))
                    .mt(px(0.))
                    .rounded(px(10.))
                    .overflow_hidden()
                    .border_1()
                    .border_color(theme.border)
                    .child(self.pane.clone()),
            )
    }
}

#[cfg(test)]
#[path = "playground_tests.rs"]
mod tests;
