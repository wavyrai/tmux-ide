//! #925: a chat pane, and a reader, have the terminals' own background, one
//! shade for every pane (#1028), and no row or chat is drawn on a terminal
//! frame. In the window of [`super`]'s tests, with its fake lane.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;

/// The chat's background is the page's, selected or not (#1028). Moving the
/// focus draws none of its rows.
#[gpui::test]
fn the_chat_background_is_the_pages_whichever_pane_is_selected(cx: &mut TestAppContext) {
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
    let page = view.read_with(cx, |view, _| rgb(view.theme().background).into());
    let chat = pane(&view, cx);
    let fill = |cx: &mut VisualTestContext| cx.update(|_, cx| chat.read(cx).fill());
    let rows = |cx: &mut VisualTestContext| -> Vec<usize> {
        cx.update(|_, cx| {
            let rows = chat.read(cx).rows().to_vec();
            rows.iter().map(|row| row.read(cx).renders).collect()
        })
    };
    assert_eq!(fill(cx), Some(page));
    for selected in ["pane-b", "pane-a"] {
        let before = rows(cx);
        view.update(cx, |view, cx| {
            view.browser_state.selected_pane = Some(selected.into());
            cx.notify();
        });
        draw(cx);
        assert_eq!(fill(cx), Some(page), "{selected} selected");
        let painted = cx.update(|_, cx| chat.read(cx).painted);
        assert_eq!(
            painted,
            Some(page),
            "{selected} selected: the painted background"
        );
        // The permission card's body (review item 1).
        let body = crate::chat_kit::permission::BODY_FILL.with(std::cell::Cell::get);
        assert_eq!(body, Some(page), "{selected} selected: the card's body");
        assert_eq!(rows(cx), before, "a row drew for the focus change");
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
/// its own, so its panel's shell is its background, the page's shade.
#[gpui::test]
fn a_reader_has_the_pages_shade(cx: &mut TestAppContext) {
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
    let page = view.read_with(cx, |view, _| rgb(view.theme().background).into());
    for selected in ["pane-a", "pane-b"] {
        view.update(cx, |view, cx| {
            view.browser_state.selected_pane = Some(selected.into());
            cx.notify();
        });
        draw(cx);
        let shell = pane_panel::SHELL_FILLS.with(|fills| fills.borrow().get("pane-b").copied());
        assert_eq!(shell, Some(page), "{selected} selected: the reader's shell");
    }
}

/// Text for the last item alone goes to its row; with word that the history
/// isn't saved in the same change, the pane gets both.
#[gpui::test]
fn an_unsaved_history_shows_also_when_it_comes_with_more_text(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    for (text, problem) in [("Hello", true), ("Hello wor", false)] {
        open.lane.edit(|chat| {
            chat.items[1] = said(2, 2, text);
            chat.saving = problem.then(|| SavingProblem {
                reason: herdr_client::tmux_daemon::SavingReason::DiskFull,
                folder: None,
            });
        });
        tick(&open.view, open.cx);
        draw(open.cx);
        let line = open.cx.debug_bounds("chat-unsaved").is_some();
        assert_eq!(line, problem, "{text}");
        let vm = pane(&open.view, open.cx);
        let vm = open.cx.update(|_, cx| vm.read(cx).view_model().clone());
        assert!(
            matches!(vm.items.last(), Some(Item::Assistant { markdown, .. }) if markdown == text)
        );
    }
}
