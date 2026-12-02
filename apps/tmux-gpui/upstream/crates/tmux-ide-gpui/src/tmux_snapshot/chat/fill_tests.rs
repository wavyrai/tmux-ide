//! #925: a chat pane, and a reader, rest on their card's fill like a
//! terminal, and the fill moves without drawing rows or the chat on a
//! terminal frame. In the window of [`super`]'s tests, with its fake lane.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;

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
