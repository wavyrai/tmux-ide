use super::*;
use crate::tmux_snapshot::{SnapshotView, browser};

#[gpui::test]
fn transient_status_preserves_terminal_geometry_without_resize(cx: &mut TestAppContext) {
    let (sender, receiver) = std::sync::mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|_, cx| browser_fixture(cx, sender));
    receiver.try_iter().for_each(drop);
    cx.simulate_resize(size(px(640.), px(400.)));
    view.update(cx, |view, _| {
        view.input_interrupted = false;
        view.developer_mode.enabled = false;
    });
    cx.update(|window, cx| {
        window.refresh();
        window.draw(cx).clear(cx);
    });
    super::super::super::fit_test_support::settle(&view, cx, &receiver);
    let canvas = view.read_with(cx, |view, _| view.input_geometry.unwrap().0);
    // The sidebar's list never moves for a notice (#359 review): it floats.
    let sidebar = cx.debug_bounds("tmux-sidebar-viewport").unwrap();
    for (ready, interrupted, status) in [
        (false, false, "Loading selection"),
        (true, true, "Keyboard ready"),
        (true, false, "Copy failed — try again"),
        (true, false, "Keyboard ready"),
        (true, false, "Connected"),
    ] {
        view.update(cx, |view, _| {
            view.browser_state.input_ready = ready;
            view.input_interrupted = interrupted;
            view.browser_state.status = status.into();
        });
        cx.update(|window, cx| {
            window.refresh();
            window.draw(cx).clear(cx);
        });
        assert_eq!(
            view.read_with(cx, |view, _| view.input_geometry.unwrap().0),
            canvas
        );
        assert!(
            receiver.try_recv().is_err(),
            "status must not enqueue any command"
        );
        let visible = !ready || interrupted || !matches!(status, "Keyboard ready" | "Connected");
        assert_eq!(cx.debug_bounds("tmux-status-viewport").is_some(), visible);
        assert_eq!(
            cx.debug_bounds("tmux-sidebar-viewport").unwrap(),
            sidebar,
            "{status}: the sidebar moved"
        );
        if visible {
            let status = cx.debug_bounds("tmux-status-viewport").unwrap();
            // Beside the sidebar it sits under the sidebar's top row (#746
            // v3, card 5); either way never over the cells.
            assert!(
                !status.intersects(&canvas),
                "status must not cover terminal cells"
            );
            // Nor Home at the top of the sidebar, nor the footer under it.
            let home = cx.debug_bounds("tmux-sidebar-home").unwrap();
            let footer = cx.debug_bounds("tmux-sidebar-footer").unwrap();
            assert!(!status.intersects(&home), "{status:?} covers Home");
            assert!(
                status.bottom() <= footer.top(),
                "{status:?} covers the footer"
            );
        }
        if ready {
            super::super::super::fit_test_support::settle(&view, cx, &receiver);
        }
    }
}

/// Bezel's glass on and off. It is off with Reduce Transparency, Increase
/// Contrast or an opaque window, and the card then has a border. Unset, a
/// test draws with whatever this Mac's settings are.
const GLASS: [bool; 2] = [true, false];

/// A workspace with `sessions` sessions whose status shows as a notice.
fn notice_fixture(
    cx: &mut TestAppContext,
    sessions: usize,
    glass: bool,
) -> (
    Entity<SnapshotView>,
    std::sync::mpsc::Receiver<browser::Command>,
    &mut VisualTestContext,
) {
    let (sender, receiver) = std::sync::mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|_, cx| browser_fixture(cx, sender));
    view.update(cx, |view, _| {
        view.chrome.force(glass);
        view.developer_mode.enabled = false;
        view.input_interrupted = false;
        view.browser_state
            .sessions
            .extend((0..sessions).map(|index| browser::Choice {
                id: format!("more-{index}"),
                label: format!("more-{index}"),
                pane_count: None,
                window_id: None,
                browser_icon: None,
                display_name_source: None,
                window_label: None,
                largest_window: None,
            }));
    });
    cx.simulate_resize(size(px(640.), px(400.)));
    (view, receiver, cx)
}

/// Turns the wheel over the sidebar's list: down, or back up.
fn wheel(cx: &mut VisualTestContext, by: f32) {
    let list = cx.debug_bounds("session-list").unwrap();
    cx.simulate_event(ScrollWheelEvent {
        position: list.center(),
        delta: ScrollDelta::Pixels(point(px(0.), px(by))),
        ..Default::default()
    });
}

/// The list's last row.
fn last_row(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Bounds<Pixels> {
    let rows = view.read_with(cx, |view, _| {
        crate::tmux_snapshot::browser_ui::sidebar::rows(&view.browser_state).len()
    });
    let last = Box::leak(format!("tmux-sidebar-row-{}", rows - 1).into_boxed_str());
    cx.debug_bounds(last).unwrap()
}

/// Shows `status` and draws until the layout has settled: the notice is
/// measured on one frame and its room is made on the next.
fn show(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    status: &str,
    interrupted: bool,
) -> String {
    view.update(cx, |view, cx| {
        view.browser_state.status = status.into();
        view.input_interrupted = interrupted;
        cx.notify();
    });
    for _ in 0..3 {
        cx.update(|window, cx| {
            window.refresh();
            window.draw(cx).clear(cx);
        });
    }
    view.read_with(cx, |view, _| view.status_line())
}

/// How many lines `text` takes at the notice's width.
fn lines(cx: &mut VisualTestContext, text: &str, width: Pixels) -> usize {
    let text = SharedString::from(text.to_owned());
    cx.update(|window, _| {
        let run = window.text_style().to_run(text.len());
        let size = px(crate::typography::SMALL.size());
        let shaped = window
            .text_system()
            .shape_text(text, size, &[run], Some(width), None)
            .unwrap();
        shaped.iter().map(|l| l.wrap_boundaries().len() + 1).sum()
    })
}

const LONGEST: [(&str, bool); 8] = [
    ("Connected", true),
    ("Window inactive — activate Tmux IDE to type", false),
    ("Reconnecting terminal — showing previous frame", true),
    (
        "Creation outcome unconfirmed (4294967295); inspect sessions before creating another.",
        true,
    ),
    (
        "Connection lost. Reopen Tmux IDE to reconnect. The terminal stopped: \
         the background service did not answer in time.",
        false,
    ),
    ("Another tmux client is sizing this window (320×100)", false),
    (
        "Keys typed as the window lost focus were not sent. Type them again.",
        true,
    ),
    ("Copy failed — try again", false),
];

/// #1024: no notice is cut in the middle of its text or of a line.
#[gpui::test]
fn the_sidebars_notice_shows_every_line(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        the_sidebars_notice_shows_every_line_with(cx, glass);
    }
}

fn the_sidebars_notice_shows_every_line_with(cx: &mut TestAppContext, glass: bool) {
    let (view, _receiver, cx) = notice_fixture(cx, 0, glass);
    show(&view, cx, "Loading", false);
    let one = cx.debug_bounds("tmux-status-viewport").unwrap();
    let line = one.size.height - px(8.);
    assert_eq!(line, px(crate::typography::SMALL.line()));
    let width = one.size.width - px(16.);
    let mut most = 0;
    for (status, interrupted) in LONGEST {
        let said = show(&view, cx, status, interrupted);
        let text = cx.debug_bounds("tmux-status-viewport").unwrap();
        let card = cx.debug_bounds("sidebar-status-notice").unwrap();
        let footer = cx.debug_bounds("tmux-sidebar-footer").unwrap();
        let home = cx.debug_bounds("tmux-sidebar-home").unwrap();
        let count = lines(cx, &said, width);
        most = most.max(count);
        assert_eq!(
            text.size.height,
            px(8.) + line * count as f32,
            "{said}: {count} lines"
        );
        assert!(
            text.top() >= card.top() && text.bottom() <= card.bottom(),
            "{said}: {text:?} is cut by {card:?}"
        );
        assert!(card.bottom() <= footer.top(), "{said}: covers the footer");
        assert!(card.top() >= home.bottom(), "{said}: covers Home");
    }
    assert!(most >= 4, "the longest notice wraps: {most}");
    // Nothing inside the card has an edge of its own.
    let card = cx.debug_bounds("sidebar-status-notice").unwrap();
    let (quads, scale) = cx.update(|window, _| (window.painted_quads(), window.scale_factor()));
    let card = card.scale(scale);
    let edged = quads.iter().filter(|quad| {
        let (edge, inside) = (quad.border_widths, quad.bounds);
        (edge.top.0 > 0. || edge.bottom.0 > 0.)
            && card.contains(&inside.center())
            && inside.size.width < card.size.width - ScaledPixels(4.)
    });
    assert_eq!(edged.count(), 0);
}

/// A text past the card's most lines ends in an ellipsis, and its tooltip
/// says it all. One that fits has no tooltip.
#[gpui::test]
fn a_notice_too_long_for_its_card_is_shortened_and_its_tooltip_is_not(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        a_notice_too_long_for_its_card_is_shortened_and_its_tooltip_is_not_with(cx, glass);
    }
}

fn a_notice_too_long_for_its_card_is_shortened_and_its_tooltip_is_not_with(
    cx: &mut TestAppContext,
    glass: bool,
) {
    let (view, _receiver, cx) = notice_fixture(cx, 0, glass);
    let long = "Couldn't forward port 3000: the remote machine refused it. ".repeat(12);
    for (status, shortened) in [("Copy failed — try again", false), (&long, true)] {
        cx.simulate_mouse_move(point(px(500.), px(200.)), None, Modifiers::default());
        show(&view, cx, "Loading", false);
        let line = cx.debug_bounds("tmux-status-viewport").unwrap().size.height - px(8.);
        show(&view, cx, status, false);
        let text = cx.debug_bounds("tmux-status-viewport").unwrap();
        let card = cx.debug_bounds("sidebar-status-notice").unwrap();
        let home = cx.debug_bounds("tmux-sidebar-home").unwrap();
        if shortened {
            assert_eq!(text.size.height, px(8.) + line * 8., "whole lines only");
        }
        assert!(text.bottom() <= card.bottom() && card.top() > home.bottom());
        cx.simulate_mouse_move(text.center(), None, Modifiers::default());
        cx.executor()
            .advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
        assert_eq!(
            cx.debug_bounds("tmux-full-text-tooltip").is_some(),
            shortened,
            "{status}"
        );
        if let Some(tooltip) = cx.debug_bounds("tmux-full-text-tooltip") {
            assert!(tooltip.size.width <= px(320.), "it wraps: {tooltip:?}");
        }
    }
}

/// The list ends above the notice, so its last row can be scrolled clear of
/// it; the rows do not move when the notice comes, and the room goes with it.
#[gpui::test]
fn every_row_can_be_scrolled_clear_of_the_notice(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        every_row_can_be_scrolled_clear_of_the_notice_with(cx, glass);
    }
}

fn every_row_can_be_scrolled_clear_of_the_notice_with(cx: &mut TestAppContext, glass: bool) {
    let (view, _receiver, cx) = notice_fixture(cx, 30, glass);
    show(&view, cx, "Connected", false);
    let first = cx.debug_bounds("tmux-sidebar-row-0").unwrap();
    let list = cx.debug_bounds("session-list").unwrap();
    let footer = cx.debug_bounds("tmux-sidebar-footer").unwrap();
    assert_eq!(
        list.bottom(),
        footer.top() - px(8.),
        "without a notice the list ends at the footer's margin"
    );
    show(&view, cx, "Connected", true);
    let card = cx.debug_bounds("sidebar-status-notice").unwrap();
    assert_eq!(cx.debug_bounds("tmux-sidebar-row-0").unwrap(), first);
    let shorter = cx.debug_bounds("session-list").unwrap();
    assert_eq!(shorter.bottom(), card.top(), "the list ends at the notice");
    wheel(cx, -5000.);
    show(&view, cx, "Connected", true);
    let last = last_row(&view, cx);
    assert!(last.bottom() <= card.top(), "{last:?} is under {card:?}");
    // Scrolled back to the top, the list has all its room again.
    wheel(cx, 5000.);
    show(&view, cx, "Connected", false);
    assert!(cx.debug_bounds("sidebar-status-notice").is_none());
    assert_eq!(
        cx.debug_bounds("session-list").unwrap().bottom(),
        list.bottom()
    );
}

/// With the list at its end the notice may go, come back or change its
/// height: the rows stay put. Scrolling back gives the room back.
#[gpui::test]
fn the_rows_stay_put_when_a_notice_goes_at_the_lists_end(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        the_rows_stay_put_when_a_notice_goes_at_the_lists_end_with(cx, glass);
    }
}

fn the_rows_stay_put_when_a_notice_goes_at_the_lists_end_with(
    cx: &mut TestAppContext,
    glass: bool,
) {
    // Many sessions, and so few that the list scrolls only for the notice.
    for sessions in [30, 7] {
        let (view, _receiver, cx) = notice_fixture(cx, sessions, glass);
        show(&view, cx, "Connected", false);
        let full = cx.debug_bounds("session-list").unwrap().bottom();
        if sessions == 7 {
            let first = cx.debug_bounds("tmux-sidebar-row-0").unwrap();
            wheel(cx, -5000.);
            show(&view, cx, "Connected", false);
            assert_eq!(cx.debug_bounds("tmux-sidebar-row-0").unwrap(), first);
        }
        let long = LONGEST[3].0;
        show(&view, cx, long, true);
        let first = cx.debug_bounds("tmux-sidebar-row-0").unwrap();
        wheel(cx, -5000.);
        show(&view, cx, long, true);
        let last = last_row(&view, cx);
        assert_ne!(
            cx.debug_bounds("tmux-sidebar-row-0"),
            Some(first),
            "{sessions}: the list scrolled"
        );
        for (status, interrupted) in [
            ("Connected", true),
            ("Connected", false),
            ("Copy failed — try again", false),
            ("Connected", false),
        ] {
            show(&view, cx, status, interrupted);
            assert_eq!(last_row(&view, cx), last, "{sessions}: {status}");
        }
        let held = cx.debug_bounds("session-list").unwrap().bottom();
        assert!(held < full);
        // Part of the way back gives part of the room back, and no jump.
        wheel(cx, 10.);
        show(&view, cx, "Connected", false);
        let moved = last_row(&view, cx);
        assert_eq!(moved.top() - last.top(), px(10.));
        let list = cx.debug_bounds("session-list").unwrap();
        assert_eq!(list.bottom() - held, px(10.));
        show(&view, cx, "Connected", false);
        assert_eq!(last_row(&view, cx), moved);
        wheel(cx, 5000.);
        show(&view, cx, "Connected", false);
        assert_eq!(cx.debug_bounds("session-list").unwrap().bottom(), full);
    }
}

/// A list that is not scrolled into the notice's room, at its top or in its
/// middle, takes all of it back at once.
#[gpui::test]
fn a_list_clear_of_the_room_takes_it_back_at_once(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        a_list_clear_of_the_room_takes_it_back_at_once_with(cx, glass);
    }
}

fn a_list_clear_of_the_room_takes_it_back_at_once_with(cx: &mut TestAppContext, glass: bool) {
    for (sessions, by, row) in [
        (1, 0., "tmux-sidebar-row-0"),
        (6, 0., "tmux-sidebar-row-0"),
        (30, 0., "tmux-sidebar-row-0"),
        (30, -200., "tmux-sidebar-row-10"),
    ] {
        let (view, _receiver, cx) = notice_fixture(cx, sessions, glass);
        show(&view, cx, "Connected", false);
        let full = cx.debug_bounds("session-list").unwrap().bottom();
        show(&view, cx, "Connected", true);
        assert!(cx.debug_bounds("session-list").unwrap().bottom() < full);
        wheel(cx, by);
        show(&view, cx, "Connected", true);
        let before = cx.debug_bounds(row).unwrap();
        show(&view, cx, "Connected", false);
        let list = cx.debug_bounds("session-list").unwrap();
        assert_eq!(list.bottom(), full, "{sessions} sessions, {by}");
        assert_eq!(
            cx.debug_bounds(row),
            Some(before),
            "{sessions} sessions, {by}"
        );
    }
}

/// A press on a row at the list's end arrives though the notice goes before
/// the button is released.
#[gpui::test]
fn a_press_on_a_row_outlives_the_notice(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        a_press_on_a_row_outlives_the_notice_with(cx, glass);
    }
}

fn a_press_on_a_row_outlives_the_notice_with(cx: &mut TestAppContext, glass: bool) {
    let (view, receiver, cx) = notice_fixture(cx, 30, glass);
    // The state answers the view's own request, so a press is current.
    view.update(cx, |view, _| {
        view.browser_state.request = view.browser_request
    });
    show(&view, cx, "Connected", true);
    wheel(cx, -5000.);
    show(&view, cx, "Connected", true);
    let at = last_row(&view, cx).center();
    receiver.try_iter().for_each(drop);
    cx.simulate_mouse_down(at, MouseButton::Left, Modifiers::default());
    show(&view, cx, "Connected", false);
    assert!(cx.debug_bounds("sidebar-status-notice").is_none());
    cx.simulate_mouse_up(at, MouseButton::Left, Modifiers::default());
    let opened = receiver.try_iter().find_map(|command| match command {
        browser::Command::Session { id, .. } => Some(id),
        _ => None,
    });
    assert_eq!(opened.as_deref(), Some("more-29"));
}

/// In the title strip, one row high, a notice takes one whole line.
#[gpui::test]
fn the_title_strips_notice_is_one_line_with_an_ellipsis(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        the_title_strips_notice_is_one_line_with_an_ellipsis_with(cx, glass);
    }
}

fn the_title_strips_notice_is_one_line_with_an_ellipsis_with(cx: &mut TestAppContext, glass: bool) {
    let (view, _receiver, cx) = notice_fixture(cx, 0, glass);
    view.update(cx, |view, _| view.sidebar_hidden = true);
    show(&view, cx, "Loading", false);
    let one = cx.debug_bounds("tmux-status-viewport").unwrap();
    for (status, interrupted) in LONGEST {
        let said = show(&view, cx, status, interrupted);
        let text = cx.debug_bounds("tmux-status-viewport").unwrap();
        let strip = cx.debug_bounds("application-drag-region").unwrap();
        assert_eq!(text.size.height, one.size.height, "{said}");
        assert!(text.left() >= strip.left() && text.right() <= strip.right());
    }
}

/// The notice is measured on the frame it comes and the list makes room on
/// the next: that frame is asked for once, and no more follow.
#[gpui::test]
fn a_new_notice_asks_for_one_more_frame(cx: &mut TestAppContext) {
    for glass in GLASS {
        eprintln!("glass: {glass}");
        a_new_notice_asks_for_one_more_frame_with(cx, glass);
    }
}

fn a_new_notice_asks_for_one_more_frame_with(cx: &mut TestAppContext, glass: bool) {
    use bezel_motion::AppExt as _;
    // No fade: its own frames would redraw the window anyway.
    cx.update(|cx| cx.set_reduced_motion(true));
    let (view, _receiver, cx) = notice_fixture(cx, 0, glass);
    show(&view, cx, "Connected", false);
    let notified = std::rc::Rc::new(std::cell::Cell::new(0));
    let count = notified.clone();
    cx.update(|_, cx| {
        cx.observe(&view, move |_, _| count.set(count.get() + 1))
            .detach();
    });
    let frame = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| {
            window.draw(cx).clear(cx);
        });
        notified.set(0);
        cx.update(|window, cx| {
            window.simulate_next_frame(cx);
        });
        notified.get()
    };
    // What the fixture's own first frames asked for.
    frame(cx);
    assert_eq!(frame(cx), 0, "an idle window asks for nothing");
    view.update(cx, |view, _| view.input_interrupted = true);
    assert_eq!(frame(cx), 1, "the notice came");
    assert_eq!(frame(cx), 0, "the room is made");
    // In the strip only the cut can ask: its tooltip needs a frame more.
    view.update(cx, |view, _| view.input_interrupted = false);
    frame(cx);
    view.update(cx, |view, _| view.sidebar_hidden = true);
    frame(cx);
    assert_eq!(frame(cx), 0, "no notice in the strip");
    view.update(cx, |view, _| view.input_interrupted = true);
    assert_eq!(frame(cx), 1, "the text is cut");
    assert_eq!(frame(cx), 0, "its tooltip is there");
}
