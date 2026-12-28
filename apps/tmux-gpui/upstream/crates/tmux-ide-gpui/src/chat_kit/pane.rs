// Contains code adapted from crates/gui/src/view/component/transcript/follow.rs and composer.rs (MIT, Copyright (c) 2026 clearloop). See apps/tmux-gpui/THIRD_PARTY_NOTICES.md.
//! The chat pane: header, transcript, permission card and composer, drawn
//! from a [`ViewModel`]. It owns no chat state beyond what the user is doing
//! in it (the draft, the pictures, an open menu); everything else arrives in
//! the view model, and everything the user asks for leaves as an [`Event`].
use super::{
    composer::{self, Attachment},
    header,
    in_view::InView,
    keys::{self, PermissionKey},
    model::{self, Answer, Asked, Install, Item, Primary, SendKind, ViewModel},
    not_installed, permission,
    rows::Row,
    saving,
    style::{self, Button},
};
use crate::typography::{self, Typeset as _};
use bezel_ui::input::{self, FieldEvent, Shape, TextField};
use gpui::{prelude::*, *};
use std::{cell::Cell, rc::Rc};

/// What the user asked of the chat. S5 hands each to the lane.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Event {
    Send {
        text: String,
        images: Vec<Attachment>,
        kind: SendKind,
    },
    Stop,
    Resume,
    /// The answer to this request.
    Answer(Asked, Answer),
    RetryNow,
    CheckAgain,
    OpenAgentSetup,
    OpenSetupGuide,
    /// The attach button: S5 opens the file picker.
    PickImages,
}

pub(crate) struct ChatPane {
    vm: ViewModel,
    rows: Vec<Entity<Row>>,
    /// Each row's height as the list last measured it.
    listed: Vec<Option<Pixels>>,
    list: ListState,
    field: Entity<TextField>,
    attachments: Vec<Attachment>,
    /// "Always allow" ticked on the waiting permission.
    always: bool,
    more_open: bool,
    /// The transcript's height when it last painted.
    room: Rc<Cell<Option<Pixels>>>,
    /// The waiting card's height when it last painted; the list does not say
    /// while it follows its end.
    card_height: Rc<Cell<Pixels>>,
    /// The waiting card was too tall for the transcript, so it was shown from
    /// its top once: the command before the buttons.
    from_top: Rc<Cell<bool>>,
    /// Whether the waiting card has been in view long enough for a key.
    in_view: InView,
    menu_open: bool,
    /// Whether the pane was narrower than 620 px when it last painted.
    compact: Rc<Cell<bool>>,
    /// Whether the pane was narrower than 440 px when it last painted.
    narrow: Rc<Cell<bool>>,
    /// The pane's own header shows the title and state: no title row here
    /// (#929 C1: the title showed twice).
    title_outside: bool,
    _field: Subscription,
    /// A message the chat could not send, put back in the composer: the hint
    /// says so while the draft is still that text.
    unsent: Option<String>,
    /// The fill of the card the pane sits on: the focused pane's or a resting
    /// pane's (#925). Every surface that shows the pane's own background
    /// draws with it. `None` in the gallery: the theme's terminal background.
    fill: Option<Hsla>,
    /// Whether its surfaces have outlines: with Increase Contrast.
    outlined: bool,
    /// The background the pane's last render painted, for the tests.
    #[cfg(test)]
    pub(crate) painted: Option<Hsla>,
    /// How many times the pane rendered: the render-count tests read it.
    pub(crate) renders: usize,
    /// How many view models the pane took: a streamed token takes none.
    #[cfg(test)]
    pub(crate) view_models: usize,
}

impl EventEmitter<Event> for ChatPane {}

impl ChatPane {
    pub(crate) fn new(vm: ViewModel, cx: &mut Context<Self>) -> Self {
        keys::init(cx);
        let field = cx.new(|cx| {
            TextField::new(cx)
                .with_frame(false)
                .with_metrics(typography::TEXT.metrics())
                .with_shape(Shape::Grow { min: 1, max: 8 })
        });
        let subscription = cx.subscribe(&field, |_, _, event: &FieldEvent, cx| {
            if matches!(event, FieldEvent::Changed(_)) {
                cx.notify();
            }
        });
        let pane = cx.entity_id();
        let rows: Vec<_> = vm
            .items
            .iter()
            .map(|item| cx.new(|_| Row::new(item.clone(), pane, false)))
            .collect();
        let list = ListState::new(
            rows.len() + usize::from(vm.permission.is_some()),
            ListAlignment::Bottom,
            px(600.),
        );
        list.set_follow_mode(FollowMode::Tail);
        Self {
            listed: vec![None; rows.len()],
            rows,
            list,
            field,
            attachments: Vec::new(),
            always: false,
            more_open: false,
            room: Rc::default(),
            card_height: Rc::default(),
            from_top: Rc::default(),
            in_view: InView::default(),
            menu_open: false,
            compact: Rc::default(),
            narrow: Rc::default(),
            title_outside: false,
            vm,
            _field: subscription,
            unsent: None,
            fill: None,
            outlined: false,
            #[cfg(test)]
            painted: None,
            renders: 0,
            #[cfg(test)]
            view_models: 0,
        }
    }

    pub(crate) fn view_model(&self) -> &ViewModel {
        &self.vm
    }

    pub(crate) fn rows(&self) -> &[Entity<Row>] {
        &self.rows
    }

    pub(crate) fn field(&self) -> &Entity<TextField> {
        &self.field
    }

    /// Takes the store's next view model. A row whose item is unchanged is
    /// not rendered again.
    pub(crate) fn set_view_model(&mut self, vm: ViewModel, cx: &mut Context<Self>) {
        let pane = cx.entity_id();
        let (rows, card) = (self.rows.len(), self.vm.permission.is_some());
        for (at, item) in vm.items.iter().enumerate() {
            match self.rows.get(at) {
                Some(row) => row.update(cx, |row, cx| row.set_item(item.clone(), cx)),
                None => {
                    let outlined = self.outlined;
                    self.rows
                        .push(cx.new(|_| Row::new(item.clone(), pane, outlined)));
                    self.listed.push(None);
                }
            }
        }
        self.rows.truncate(vm.items.len());
        self.listed.truncate(vm.items.len());
        if self.vm.permission != vm.permission {
            self.always = false;
            self.more_open = false;
            if self.from_top.take() {
                self.list.set_follow_mode(FollowMode::Tail);
            }
        }
        self.vm = vm;
        #[cfg(test)]
        {
            self.view_models += 1;
        }
        // Only what came or went, so the list keeps its place: a reader's, or
        // that of a card shown from its top.
        let after = self.rows.len();
        let same = rows.min(after);
        if after != rows {
            self.list.splice(same..rows, after - same);
        }
        let now = self.vm.permission.is_some();
        if now != card {
            self.list
                .splice(after..after + usize::from(card), usize::from(now));
        }
        cx.notify();
    }

    /// One streamed token for the assistant row at `item`: only that row
    /// renders again.
    pub(crate) fn append_text(&mut self, item: usize, text: &str, cx: &mut Context<Self>) {
        if let Some(row) = self.rows.get(item) {
            row.update(cx, |row, cx| row.append(text, cx));
        }
        if let Some(Item::Assistant { markdown, .. }) = self.vm.items.get_mut(item) {
            markdown.push_str(text);
        }
    }

    fn draft_empty(&self, cx: &App) -> bool {
        self.attachments.is_empty() && self.field.read(cx).content().trim().is_empty()
    }

    pub(crate) fn primary(&self, cx: &App) -> Primary {
        self.vm.primary(self.draft_empty(cx))
    }

    /// The pane sits under a header that shows its title and state, so it
    /// draws no title row of its own (#929 C1).
    pub(crate) fn set_title_outside(&mut self, outside: bool) {
        self.title_outside = outside;
    }

    /// Takes the fill of the card under the pane (#925). It does not notify:
    /// the host draws the pane afresh on the frame the focus moved. Rows
    /// never paint the pane's background, so none of them renders for it.
    /// True when the fill changed.
    pub(crate) fn set_fill(&mut self, fill: Hsla) -> bool {
        let changed = self.fill != Some(fill);
        self.fill = Some(fill);
        changed
    }

    /// Whether surfaces have outlines. Returns whether that changed.
    pub(crate) fn set_outlined(&mut self, outlined: bool, cx: &mut Context<Self>) -> bool {
        for row in &self.rows {
            row.update(cx, |row, cx| row.set_outlined(outlined, cx));
        }
        std::mem::replace(&mut self.outlined, outlined) != outlined
    }

    /// What the transcript shows of the window.
    #[cfg(test)]
    pub(crate) fn shown(&self) -> Bounds<Pixels> {
        self.list.viewport_bounds()
    }

    /// The first thing the transcript shows, for the tests.
    #[cfg(test)]
    pub(crate) fn list_top(&self) -> ListOffset {
        self.list.logical_scroll_top()
    }

    #[cfg(test)]
    pub(crate) fn outlined(&self) -> bool {
        self.outlined
    }

    pub(crate) fn fill(&self) -> Option<Hsla> {
        self.fill
    }

    /// The window's palette, with the pane's background as its card fill.
    fn theme(&self, cx: &App) -> style::Look {
        let mut theme = style::theme(cx);
        theme.high = self.outlined;
        if let Some(fill) = self.fill {
            theme.theme.terminal_bg = fill;
        }
        theme
    }

    /// A sent message that did not go out: it goes back in the composer,
    /// and the hint says it was not sent.
    pub(crate) fn restore_draft(&mut self, text: &str, cx: &mut Context<Self>) {
        let restored = match self.field.read(cx).content().trim().is_empty() {
            true => text.to_owned(),
            false => format!("{text}\n{}", self.field.read(cx).content()),
        };
        self.field
            .update(cx, |field, cx| field.set_content(restored.clone(), cx));
        self.unsent = Some(restored);
        cx.notify();
    }

    /// Whether the hint says a message was not sent.
    pub(crate) fn shows_unsent(&self, cx: &App) -> bool {
        self.unsent.as_deref() == Some(self.field.read(cx).content().as_ref())
    }

    /// Sends the draft, if anything can be sent now.
    pub(crate) fn send(&mut self, cx: &mut Context<Self>) {
        let Some(kind) = self.vm.send_kind(self.draft_empty(cx)) else {
            return;
        };
        let text = self.field.read(cx).content().to_string();
        self.field.update(cx, |field, cx| field.clear(cx));
        self.unsent = None;
        cx.emit(Event::Send {
            text,
            images: std::mem::take(&mut self.attachments),
            kind,
        });
        cx.notify();
    }

    fn press_primary(&mut self, cx: &mut Context<Self>) {
        match self.primary(cx) {
            Primary::Stop => cx.emit(Event::Stop),
            Primary::Resume => cx.emit(Event::Resume),
            Primary::Send { ready: true } => self.send(cx),
            Primary::Send { ready: false } => {}
        }
    }

    /// The answer to this request, while it is the one waiting.
    fn answer(&mut self, request: Asked, answer: Answer, cx: &mut Context<Self>) {
        if !self.vm.answers_shown() || self.waiting().as_ref() != Some(&request) {
            return;
        }
        self.more_open = false;
        cx.emit(Event::Answer(request, answer));
        cx.notify();
    }

    /// Whether something lies over the pane: a card under it is not read.
    /// True when that changed.
    pub(crate) fn set_covered(&mut self, covered: bool) -> bool {
        self.in_view.cover(covered)
    }

    fn waiting(&self) -> Option<Asked> {
        self.vm.permission.as_ref().map(|p| p.key.clone())
    }

    /// The waiting request, if a key may answer it now: its card has been in
    /// view for a moment, and the key is not one held since before. A press
    /// on a card out of view brings it there instead.
    fn answerable(&mut self, held: bool, cx: &mut Context<Self>) -> Option<Asked> {
        let request = self.waiting().filter(|_| !held)?;
        if !self.in_view.shows(&request) {
            self.from_top.set(false);
            self.list.set_follow_mode(FollowMode::Tail);
            cx.notify();
        }
        self.in_view
            .read(&request, cx.background_executor().now())
            .then_some(request)
    }

    /// Return in the message box. While a request waits, sending denies it,
    /// so the key must be one that may answer.
    fn send_key(&mut self, held: bool, cx: &mut Context<Self>) {
        let denies = self.vm.send_kind(self.draft_empty(cx)) == Some(SendKind::DenyAndRedirect);
        if !held && (!denies || self.answerable(held, cx).is_some()) {
            self.send(cx);
        }
    }

    /// Cmd+Return and Cmd+Backspace on a waiting permission. Returns whether
    /// the key was its, also when it answered nothing.
    pub(crate) fn permission_key(
        &mut self,
        key: PermissionKey,
        held: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        match keys::permission_answer(key, self.vm.answers_shown(), self.always) {
            Some(answer) => {
                if let Some(request) = self.answerable(held, cx) {
                    self.answer(request, answer, cx);
                }
                true
            }
            None => false,
        }
    }

    /// Pictures on the clipboard become attachments; anything else is the
    /// field's to paste.
    fn paste(&mut self, _: &input::Paste, _: &mut Window, cx: &mut Context<Self>) {
        if !composer::IMAGE_INPUT {
            return;
        }
        let Some(item) = cx.read_from_clipboard() else {
            return;
        };
        let pictures = composer::pictures(&item);
        if pictures.is_empty() {
            return;
        }
        self.attachments.extend(pictures);
        cx.stop_propagation();
        cx.notify();
    }

    /// The list item at `ix`: a row, or the permission card after them.
    fn list_item(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if let Some(row) = self.rows.get(ix) {
            let height = row.read(cx).height().get();
            return match height {
                Some(height) => row
                    .clone()
                    .cached_isolated(StyleRefinement::default().w_full().h(height))
                    .into_any_element(),
                // First paint: measured from its content, then cached.
                None => row.clone().into_any_element(),
            };
        }
        let _ = window;
        let Some(request) = self.vm.permission.clone() else {
            return div().into_any_element();
        };
        let theme = self.theme(cx);
        let away = self.vm.away().then_some(self.vm.machine.name.as_str());
        let held = self.vm.answers_held();
        let height = self.card_height.clone();
        let key = request.key.clone();
        let this = cx.entity();
        let handlers = permission::Handlers {
            toggle_always: Rc::new({
                let this = this.clone();
                move |_, cx| {
                    this.update(cx, |pane, cx| {
                        pane.always = !pane.always;
                        pane.remeasure_card();
                        cx.notify();
                    })
                }
            }),
            toggle_more: Rc::new({
                let this = this.clone();
                move |_, cx| {
                    this.update(cx, |pane, cx| {
                        pane.more_open = !pane.more_open;
                        cx.notify();
                    })
                }
            }),
            answer: Rc::new(move |answer, _, cx| {
                this.update(cx, |pane, cx| pane.answer(key.clone(), answer, cx));
            }),
        };
        div()
            .px(px(crate::lattice::BLOCK))
            .pb(px(crate::lattice::INSET))
            .relative()
            .child(
                canvas(
                    move |bounds, _, _| height.set(bounds.size.height),
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
            .child(self.in_view.card(request.key.clone()))
            .child(permission::card(
                permission::Card {
                    permission: &request,
                    room: self.room.get(),
                    away,
                    held,
                    always: self.always,
                    more_open: self.more_open,
                },
                handlers,
                &theme,
            ))
            .into_any_element()
    }

    fn remeasure_card(&self) {
        if self.vm.permission.is_some() {
            let last = self.rows.len();
            self.list.remeasure_items(last..last + 1);
        }
    }

    /// Rows whose height changed since the list measured them.
    fn remeasure_rows(&mut self, cx: &App) {
        for (at, row) in self.rows.iter().enumerate() {
            let height = row.read(cx).height().get();
            if self.listed[at] != height {
                self.listed[at] = height;
                self.list.remeasure_items(at..at + 1);
            }
        }
    }

    fn transcript(&mut self, cx: &mut Context<Self>) -> AnyElement {
        self.remeasure_rows(cx);
        let state = self.list.clone();
        let wheel = state.clone();
        div()
            .id("chat-transcript")
            .flex_1()
            .min_h_0()
            // Each row keeps its own sides, so a step's hover fill can stand
            // out past the text.
            .pt(px(crate::lattice::BLOCK))
            .when(self.vm.away(), |t| t.opacity(0.55))
            // Upward input releases following; reaching the end takes it up again.
            .on_scroll_wheel(move |event, _, _| {
                let delta = event.delta.pixel_delta(px(20.)).y;
                if delta > px(0.) && wheel.max_offset_for_scrollbar().y > px(0.) {
                    wheel.set_follow_mode(FollowMode::Normal);
                } else if delta < px(0.) && at_end(&wheel) && !wheel.is_following_tail() {
                    wheel.set_follow_mode(FollowMode::Tail);
                }
            })
            .child(
                list(
                    state,
                    cx.processor(|pane, ix, window, cx| pane.list_item(ix, window, cx)),
                )
                .size_full(),
            )
            .into_any_element()
    }

    fn banner(&self, theme: &style::Look, cx: &mut Context<Self>) -> Option<AnyElement> {
        let model::Link::Away { attempt, next_in } = self.vm.link else {
            return None;
        };
        let machine = self.vm.machine.name.clone();
        Some(
            theme
                .outlined(div())
                .debug_selector(|| "chat-away-banner".into())
                .flex_none()
                .mx(px(crate::lattice::BLOCK))
                .mt(px(crate::lattice::GAP))
                .px(px(crate::lattice::INSET))
                .py(px(crate::lattice::GAP))
                .flex()
                .items_center()
                .gap(px(crate::lattice::GAP))
                .rounded(px(crate::lattice::size::ROW_RADIUS))
                .bg(theme.surface_raised)
                .typeset(typography::SMALL)
                .text_color(theme.text_muted)
                .child(style::spinner(theme))
                .child(
                    div()
                        .text_color(theme.text)
                        .weight(typography::MEDIUM)
                        .child(format!("{machine} is reconnecting")),
                )
                .child(format!(
                    "The chat keeps running there. Try {attempt}, next in {} s.",
                    next_in.as_secs()
                ))
                .child(div().flex_1())
                .child(
                    style::button("chat-retry", Button::Plain, "Retry now", theme)
                        .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::RetryNow))),
                )
                .into_any_element(),
        )
    }

    /// The line that says the chat's history isn't being saved, where the
    /// one about reconnecting is.
    fn unsaved(&self, compact: bool, theme: &style::Look) -> Option<AnyElement> {
        let reason = self.vm.unsaved_reason()?;
        let folder = self.vm.unsaved_folder().filter(|_| !compact);
        Some(saving::line(reason, folder, theme).into_any_element())
    }

    fn composer(&self, theme: &style::Look, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity();
        let handlers = composer::Handlers {
            primary: Rc::new({
                let this = this.clone();
                move |_, cx| this.update(cx, |pane, cx| pane.press_primary(cx))
            }),
            attach: Rc::new({
                let this = this.clone();
                move |_, cx| this.update(cx, |_, cx| cx.emit(Event::PickImages))
            }),
            remove: Rc::new(move |at, _, cx| {
                this.update(cx, |pane, cx| {
                    if at < pane.attachments.len() {
                        pane.attachments.remove(at);
                        cx.notify();
                    }
                })
            }),
        };
        composer::view(
            composer::Composer {
                field: &self.field,
                placeholder: self
                    .field
                    .read(cx)
                    .content()
                    .is_empty()
                    .then(|| self.vm.placeholder()),
                attachments: &self.attachments,
                primary: self.primary(cx),
                hint: match self.shows_unsent(cx) {
                    true => {
                        "Not sent: the chat was not connected. Your message is back here.".into()
                    }
                    false => self.vm.hint(self.draft_empty(cx)),
                },
                notice: self.shows_unsent(cx),
                off: self.vm.away(),
                focused: self.field.focus_handle(cx).is_focused(window),
                narrow: self.narrow.get(),
            },
            handlers,
            theme,
        )
        .into_any_element()
    }

    fn not_installed(&self, missing: &model::Missing, cx: &mut Context<Self>) -> AnyElement {
        let theme = self.theme(cx);
        let this = cx.entity();
        let emit = |event: Event| -> permission::OnClick {
            let this = this.clone();
            Rc::new(move |_, cx| this.update(cx, |_, cx| cx.emit(event.clone())))
        };
        let command = missing.command.clone();
        not_installed::body(
            &self.vm,
            missing,
            not_installed::Handlers {
                docs: emit(Event::OpenSetupGuide),
                setup: emit(Event::OpenAgentSetup),
                check: emit(Event::CheckAgain),
                copy: Rc::new(move |_, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(command.clone()))
                }),
            },
            &theme,
        )
        .into_any_element()
    }
}

fn at_end(state: &ListState) -> bool {
    state.max_offset_for_scrollbar().y + state.scroll_px_offset_for_scrollbar().y <= px(0.)
}

impl Render for ChatPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.renders += 1;
        let theme = self.theme(cx);
        let compact = self.compact.get();
        let menu_open = self.menu_open && compact;
        let measured = self.compact.clone();
        let measured_narrow = self.narrow.clone();
        let (list, room, card_height, from_top) = (
            self.list.clone(),
            self.room.clone(),
            self.card_height.clone(),
            self.from_top.clone(),
        );
        let card = self.vm.permission.is_some().then_some(self.rows.len());
        let pane = cx.entity_id();
        let meta = header::meta_row(
            &self.vm,
            compact,
            menu_open,
            |trigger| {
                trigger.on_click(cx.listener(|pane, _, _, cx| {
                    pane.menu_open = !pane.menu_open;
                    cx.notify();
                }))
            },
            &theme,
        );
        let body = match &self.vm.install {
            Install::Missing(missing) => self.not_installed(&missing.clone(), cx),
            Install::Found => self.transcript(cx),
        };
        let composer =
            matches!(self.vm.install, Install::Found).then(|| self.composer(&theme, window, cx));
        let banner = self.banner(&theme, cx);
        let unsaved = self.unsaved(compact, &theme);
        div()
            .key_context(keys::CONTEXT)
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg({
                #[cfg(test)]
                {
                    self.painted = Some(theme.terminal_bg);
                }
                theme.terminal_bg
            })
            .text_color(theme.text)
            .on_action(cx.listener(|pane, _: &keys::AllowPermission, window, cx| {
                pane.permission_key(PermissionKey::Allow, window.key_is_held(), cx);
            }))
            .on_action(cx.listener(|pane, _: &keys::DenyPermission, window, cx| {
                pane.permission_key(PermissionKey::Deny, window.key_is_held(), cx);
            }))
            .on_action(cx.listener(|pane, _: &keys::Stop, _, cx| {
                if pane.primary(cx) == Primary::Stop {
                    cx.emit(Event::Stop);
                }
            }))
            .on_action(cx.listener(|pane, _: &keys::NewLine, window, cx| {
                pane.field.update(cx, |field, cx| {
                    field.replace_text_in_range(None, "\n", window, cx);
                });
            }))
            // The field binds Cmd+Backspace and Return itself; a waiting
            // permission and the send key take them first.
            .capture_action(
                cx.listener(|pane, _: &input::DeleteToLineStart, window, cx| {
                    if pane.permission_key(PermissionKey::Deny, window.key_is_held(), cx) {
                        cx.stop_propagation();
                    }
                }),
            )
            .capture_action(cx.listener(|pane, _: &input::InsertNewline, window, cx| {
                pane.send_key(window.key_is_held(), cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(Self::paste))
            .debug_selector(|| "chat-pane".into())
            .when(!self.title_outside, |pane| {
                pane.child(header::title_row(&self.vm, &theme))
            })
            .child(meta)
            .children(banner)
            .children(unsaved)
            .child(body)
            .children(composer)
            .child(self.in_view.frame(menu_open))
            .child(
                canvas(
                    move |bounds, _, cx| {
                        let compact = model::compact(bounds.size.width);
                        let narrow = model::narrow(bounds.size.width);
                        if measured.get() != compact || measured_narrow.get() != narrow {
                            measured.set(compact);
                            measured_narrow.set(narrow);
                            cx.notify(pane);
                        }
                        let Some(card) = card else {
                            return;
                        };
                        let shown = list.viewport_bounds().size.height;
                        if room.replace(Some(shown)) != Some(shown) {
                            list.remeasure_items(card..card + 1);
                            cx.notify(pane);
                        } else if !from_top.get()
                            && list.is_following_tail()
                            && card_height.get() > shown
                        {
                            from_top.set(true);
                            list.scroll_to(ListOffset {
                                item_ix: card,
                                offset_in_item: px(0.),
                            });
                            cx.notify(pane);
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
    }
}
