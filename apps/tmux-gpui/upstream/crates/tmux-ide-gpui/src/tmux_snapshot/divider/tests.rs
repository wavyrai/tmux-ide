#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;
use herdr_client::protocol::{CellData, FrameData};
use std::sync::Arc;
mod preview_cases;
fn state(axis: Axis) -> browser::State {
    let regions = if axis == Axis::Cols {
        vec![region("a", 0, 0, 5, 9), region("b", 6, 0, 5, 9)]
    } else {
        vec![region("a", 0, 0, 11, 4), region("b", 0, 5, 11, 4)]
    };
    browser::State {
        request: 7,
        surface: browser::Surface::Workspace,
        input_ready: true,
        resize_token: Some("312b2c16-a13d-4411-82e5-1fdb58adab92".into()),
        selected_session: Some("session-a".into()),
        selected_pane: Some("a".into()),
        panes: regions
            .iter()
            .map(|r| browser::Choice {
                id: r.id.clone(),
                label: "Pane".into(),
                pane_count: None,
                window_id: Some("window".into()),
                browser_icon: None,
                display_name_source: None,
                window_label: None,
                largest_window: None,
            })
            .collect(),
        regions,
        frame: Some(
            Arc::new(FrameData {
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
            })
            .into(),
        ),
        ..Default::default()
    }
}
fn region(id: &str, left: u16, top: u16, width: u16, height: u16) -> hit_regions::Region {
    hit_regions::Region {
        id: id.into(),
        left,
        top,
        width,
        height,
    }
}
fn bounds() -> Bounds<Pixels> {
    Bounds::new(
        point(px(10.), px(20.)),
        size(px(110.), px(9. * crate::terminal::CELL_HEIGHT)),
    )
}
fn point_at(x: f32, y: f32) -> Point<Pixels> {
    bounds().origin + point(px(x * 10.), px(y * crate::terminal::CELL_HEIGHT))
}

#[test]
fn both_axes_commit_exact_outer_cells_only_after_motion_and_clamp_both_panes() {
    for axis in [Axis::Cols, Axis::Rows] {
        let s = state(axis);
        let start = if axis == Axis::Cols {
            (5.5, 2.)
        } else {
            (2., 4.5)
        };
        let mut drag = Drag::begin(
            &s,
            bounds(),
            10.,
            crate::terminal::CELL_HEIGHT,
            point_at(start.0, start.1),
        )
        .unwrap();
        assert!(drag.command().is_none());
        let end = if axis == Axis::Cols {
            (7.5, 2.)
        } else {
            (2., 5.5)
        };
        assert!(drag.update(point_at(end.0, end.1)));
        let expected = if axis == Axis::Cols { 7 } else { 5 };
        assert!(
            matches!(drag.command(),Some(browser::Command::ResizePane{id,cells,axis:a,request:7,..}) if id=="a" && cells==expected && a==axis)
        );
        assert!(drag.update(point_at(-1000., -1000.)));
        assert_eq!(drag.cells, if axis == Axis::Cols { 2 } else { 3 });
        assert!(drag.update(point_at(10000., 10000.)));
        assert_eq!(
            drag.cells,
            drag.split.total - if axis == Axis::Cols { 2 } else { 3 }
        );
    }
}
#[test]
fn preview_follows_the_pointer_target_on_both_axes_without_leaving_the_frame() {
    for axis in [Axis::Cols, Axis::Rows] {
        let s = state(axis);
        let start = if axis == Axis::Cols {
            (5.5, 2.)
        } else {
            (2., 4.5)
        };
        let mut drag = Drag::begin(
            &s,
            bounds(),
            10.,
            crate::terminal::CELL_HEIGHT,
            point_at(start.0, start.1),
        )
        .unwrap();
        let extent = if axis == Axis::Cols { 11 } else { 9 };
        assert_eq!(preview_edge(&drag.split, drag.cells, extent), None);
        let end = if axis == Axis::Cols {
            (7.5, 2.)
        } else {
            (2., 5.5)
        };
        assert!(drag.update(point_at(end.0, end.1)));
        let expected = if axis == Axis::Cols { 7 } else { 5 };
        assert_eq!(
            preview_edge(&drag.split, drag.cells, extent),
            Some(expected)
        );
        assert_eq!(preview_edge(&drag.split, drag.cells, expected), None);
    }
}
#[test]
fn content_only_updates_survive_but_topology_lifetime_selection_and_presence_do_not() {
    let original = state(Axis::Cols);
    let drag = Drag::begin(
        &original,
        bounds(),
        10.,
        crate::terminal::CELL_HEIGHT,
        point_at(5.5, 2.),
    )
    .unwrap();
    let mut busy = original.clone();
    Arc::make_mut((busy.frame.as_mut().unwrap()).legacy_mut()).cells[0].symbol = "busy".into();
    assert!(!(original.frame.as_ref().unwrap()).same(busy.frame.as_ref().unwrap()));
    assert!(drag.compatible(&busy));
    for case in 0..8 {
        let mut changed = original.clone();
        match case {
            0 => changed.resize_token = Some("new lifetime".into()),
            1 => changed.regions[0].width = 4,
            2 => changed.request += 1,
            3 => changed.selected_session = Some("other".into()),
            4 => changed.selected_pane = Some("b".into()),
            5 => changed.presence_revision += 1,
            6 => changed.input_ready = false,
            _ => changed.frame = None,
        }
        assert!(!drag.compatible(&changed), "{case}");
    }
}
#[test]
fn content_outer_edges_nonoverlapping_splits_and_styled_gaps_are_not_handles() {
    let mut s = state(Axis::Cols);
    for (x, y) in [
        (0., 0.),
        (4.9, 2.),
        (6., 2.),
        (11., 2.),
        (-1., 2.),
        (f32::NAN, 2.),
    ] {
        assert!(at(&s, x, y).is_none());
    }
    assert!(at(&s, 5.5, 2.).is_some());
    Arc::make_mut((s.frame.as_mut().unwrap()).legacy_mut()).cells[27].bg = 0x123456;
    assert!(at(&s, 5.5, 2.).is_none());
    s = state(Axis::Cols);
    s.regions[1].top = 5;
    s.regions[1].height = 4;
    assert!(at(&s, 5.5, 2.).is_none());
    s = state(Axis::Cols);
    s.resize_token = None;
    assert!(at(&s, 5.5, 2.).is_none());
}

fn with_regions(regions: Vec<hit_regions::Region>) -> browser::State {
    let mut s = state(Axis::Cols);
    s.panes = regions
        .iter()
        .map(|r| pane(&r.id, Some("window")))
        .collect();
    s.regions = regions;
    s
}
#[test]
fn origin_t_and_inverse_t_segments_target_leading_pane_and_exclude_junctions() {
    for (regions, hits, junction) in [
        (
            vec![
                region("a", 0, 0, 5, 4),
                region("c", 0, 5, 5, 4),
                region("b", 6, 0, 5, 9),
            ],
            vec![(5., 2., "a", Axis::Cols), (5., 7., "c", Axis::Cols)],
            (5., 4.),
        ),
        (
            vec![
                region("a", 0, 0, 5, 9),
                region("b", 6, 0, 5, 4),
                region("c", 6, 5, 5, 4),
            ],
            vec![(5., 2., "a", Axis::Cols), (5., 7., "a", Axis::Cols)],
            (5., 4.),
        ),
        (
            vec![
                region("a", 0, 0, 5, 4),
                region("c", 6, 0, 5, 4),
                region("b", 0, 5, 11, 4),
            ],
            vec![(2., 4., "a", Axis::Rows), (8., 4., "c", Axis::Rows)],
            (5., 4.),
        ),
        (
            vec![
                region("a", 0, 0, 11, 4),
                region("b", 0, 5, 5, 4),
                region("c", 6, 5, 5, 4),
            ],
            vec![(2., 4., "a", Axis::Rows), (8., 4., "a", Axis::Rows)],
            (5., 4.),
        ),
    ] {
        let s = with_regions(regions);
        for (x, y, id, axis) in hits {
            let split = at(&s, x, y).unwrap();
            assert_eq!((split.id.as_str(), split.axis), (id, axis));
            let mut drag = Drag::begin(
                &s,
                bounds(),
                10.,
                crate::terminal::CELL_HEIGHT,
                point_at(x, y),
            )
            .unwrap();
            assert!(drag.command().is_none());
            assert!(drag.update(point_at(x + 1., y + 1.)));
            assert!(
                matches!(drag.command(), Some(browser::Command::ResizePane { id: target, axis: actual, .. }) if target == id && actual == axis)
            );
        }
        assert!(at(&s, junction.0, junction.1).is_none());
    }
}
#[test]
fn nonorigin_alternating_axis_outer_boundaries_are_not_guessed_from_rectangles() {
    // The upper-left group has its own horizontal split. Resizing a1 can move
    // its inner boundary rather than the outer boundary facing the tall pane.
    let s = with_regions(vec![
        region("a0", 0, 0, 2, 4),
        region("a1", 3, 0, 2, 4),
        region("bottom", 0, 5, 5, 4),
        region("right", 6, 0, 5, 9),
    ]);
    assert!(at(&s, 5., 2.).is_none());
    assert!(at(&s, 2., 2.).is_some()); // Existing equal-span inner split.
    let transposed = with_regions(vec![
        region("a0", 0, 0, 5, 2),
        region("a1", 0, 3, 5, 2),
        region("right", 6, 0, 5, 5),
        region("bottom", 0, 6, 11, 3),
    ]);
    assert!(at(&transposed, 2., 5.).is_none());
    assert!(at(&transposed, 2., 2.).is_some());
}

use std::sync::mpsc;
fn pane(id: &str, window: Option<&str>) -> browser::Choice {
    browser::Choice {
        id: id.into(),
        label: "Pane".into(),
        pane_count: None,
        window_id: window.map(str::to_owned),
        browser_icon: None,
        display_name_source: None,
        window_label: None,
        largest_window: None,
    }
}
fn make_view(
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
    sender: mpsc::SyncSender<browser::Command>,
) -> SnapshotView {
    crate::tmux_snapshot::fit_test_support::fixture_view(
        window,
        cx,
        sender,
        7,
        browser::State {
            surface: browser::Surface::Workspace,
            input_ready: true,
            sessions: vec![pane("session-a", None)],
            panes: vec![
                pane("pane-a", Some("window-a")),
                pane("pane-b", Some("window-b")),
            ],
            selected_session: Some("session-a".into()),
            ..Default::default()
        },
    )
}

#[gpui::test]
fn native_handler_path_emits_one_resize_never_terminal_input_or_optimistic_frame(
    cx: &mut TestAppContext,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|_,cx|view.update(cx,|view,cx|{
        view.browser_state=state(Axis::Cols);
        view.frame=view.browser_state.frame.clone();view.painted_frame=view.frame.clone();
        view.input_geometry=Some((bounds(),Bounds::default()));view.input_cell_width=Some(10.);
        assert!(view.begin_divider(view.test_cell_point(5.5,2.),cx));
        assert!(view.selection.is_none());
        assert!(!view.offer_terminal_input(cx));
        assert!(receiver.try_recv().is_err());
        // A fresh output frame with identical topology does not kill the gesture.
        Arc::make_mut((view.browser_state.frame.as_mut().unwrap()).legacy_mut()).cells[0].symbol="output".into();
        view.frame=view.browser_state.frame.clone();view.painted_frame=view.frame.clone();
        let actual=view.frame.clone().unwrap();
        view.move_divider(view.test_cell_point(5.5,2.)+point(px(20.),px(0.)),false,cx);
        assert!(receiver.try_recv().is_err());
        view.move_divider(view.test_cell_point(5.5,2.)+point(px(20.),px(0.)),true,cx);
        assert!(matches!(receiver.try_recv().unwrap(),browser::Command::ResizePane{request:7,id,cells:7,axis:Axis::Cols,..} if id=="a"));
        assert!(receiver.try_recv().is_err());assert!(view.divider.is_none());
        assert!((view.frame.as_ref().unwrap()).same(&actual));
        // A changed pixel transform invalidates release, even when tokens match.
        assert!(view.begin_divider(view.test_cell_point(5.5,2.),cx));
        view.input_cell_width=Some(11.);
        view.move_divider(view.test_cell_point(5.5,2.)+point(px(20.),px(0.)),true,cx);
        assert!(receiver.try_recv().is_err());assert!(view.divider.is_none());
    }));
}

#[gpui::test]
fn native_lower_header_preserves_horizontal_drag_and_external_row_excludes_resize(
    cx: &mut TestAppContext,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Rows);
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let header = cx.debug_bounds("pane-card-header:a").unwrap();
    let (grid, _width) = view.read_with(cx, |view, _| {
        assert_eq!(
            view.lower_pane_headers(view.input_cell_width.unwrap())
                .len(),
            2
        );
        (
            view.input_geometry.unwrap().0,
            view.input_cell_width.unwrap(),
        )
    });
    assert_eq!(
        header.size.height,
        px(crate::tmux_snapshot::pane_cards::HEADER)
    );
    assert!(grid.top() <= header.top());
    let expected = view.read_with(cx, |v, _| v.test_fitted_grid());
    assert_eq!(
        crate::tmux_snapshot::fit_test_support::settle(&view, cx, &receiver),
        expected
    );
    let start = view.read_with(cx, |v, _| v.test_cell_point(2., 4.5));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    view.read_with(cx, |view, _| assert!(view.divider.is_some()));
    let end = start + point(px(0.), px(crate::terminal::CELL_HEIGHT));
    cx.simulate_mouse_move(end, Some(MouseButton::Left), Modifiers::default());
    cx.simulate_mouse_up(end, MouseButton::Left, Modifiers::default());
    assert!(receiver.try_iter().any(|command| matches!(
        command,
        browser::Command::ResizePane {
            axis: Axis::Rows,
            cells: 5,
            ..
        }
    )));
}

#[test]
fn staged_owner_keeps_motion_local_retains_release_and_orders_cancel_under_backpressure() {
    let mut s = state(Axis::Cols);
    s.resize_gesture_supported = true;
    let drag = Drag::begin(
        &s,
        bounds(),
        10.,
        crate::terminal::CELL_HEIGHT,
        point_at(5.5, 2.),
    )
    .unwrap();
    let mut owner = Owner::default();
    owner.begin(&drag);
    let (sender, receiver) = mpsc::sync_channel(1);
    assert!(!owner.flush(&sender, true, true));
    owner.offer(6, false);
    owner.offer(7, false);
    owner.offer(8, false);
    owner.flush(&sender, true, true); // full: retain only latest target
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::ResizeGesture {
            update: gesture::Update::Begin { cells: 5, .. },
            ..
        }
    ));
    owner.flush(&sender, true, true);
    assert!(
        receiver.try_recv().is_err(),
        "pointer motion must not reflow the terminal"
    );
    owner.offer(7, true);
    owner.flush(&sender, false, true);
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::ResizeGesture {
            update: gesture::Update::Release { cells: 7 },
            ..
        }
    ));
    assert!(owner.busy()); // release is not an acknowledged completion
    s.resize_gesture = Some(gesture::Ack {
        gesture: drag.gesture.clone().unwrap(),
        id: "a".into(),
        axis: Axis::Cols,
        phase: gesture::Phase::Settled,
        revision: 2,
        token: s.resize_token.clone(),
        cells: 7,
    });
    owner.observe(&s);
    assert!(!owner.busy());
    owner.begin(&drag);
    owner.flush(&sender, true, true);
    owner.flush(&sender, false, false); // full: cancellation retained
    receiver.try_recv().unwrap();
    owner.flush(&sender, false, false);
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::ResizeGesture {
            update: gesture::Update::Cancel,
            ..
        }
    ));
    assert!(owner.busy()); // cancellation stays owned until acknowledged
    s.resize_gesture.as_mut().unwrap().phase = gesture::Phase::Cancelled;
    s.resize_gesture.as_mut().unwrap().revision = 3;
    owner.observe(&s);
    assert!(!owner.busy());
    owner.begin(&drag);
    owner.flush(&sender, false, false); // never-queued begin retires locally
    assert!(!owner.busy());
    assert!(receiver.try_recv().is_err());
}
#[test]
fn continuous_ack_preserves_pending_but_requires_same_settled_split_and_identity() {
    let mut s = state(Axis::Cols);
    s.resize_gesture_supported = true;
    let drag = Drag::begin(
        &s,
        bounds(),
        10.,
        crate::terminal::CELL_HEIGHT,
        point_at(5.5, 2.),
    )
    .unwrap();
    s.resize_gesture = Some(gesture::Ack {
        gesture: drag.gesture.clone().unwrap(),
        id: "a".into(),
        axis: Axis::Cols,
        phase: gesture::Phase::Pending,
        revision: 1,
        token: None,
        cells: 5,
    });
    s.resize_token = None;
    assert!(drag.compatible(&s));
    let frame = s.frame.take();
    s.input_ready = false;
    assert!(
        drag.compatible(&s),
        "pending skew must retain gesture without input authority or frame"
    );
    s.frame = frame;
    s.input_ready = true;
    s.selected_pane = Some("b".into());
    assert!(!drag.compatible(&s));
    s.selected_pane = Some("a".into());
    let token = uuid::Uuid::new_v4().to_string();
    s.resize_token = Some(token.clone());
    s.regions[0].width = 7;
    s.regions[1].left = 8;
    s.regions[1].width = 3;
    let ack = s.resize_gesture.as_mut().unwrap();
    ack.phase = gesture::Phase::Dragging;
    ack.token = Some(token);
    ack.cells = 7;
    assert!(drag.compatible(&s));
    s.regions[1].id = "foreign-neighbor".into();
    assert!(!drag.compatible(&s));
    s.regions[1].id = "b".into();
    s.resize_gesture.as_mut().unwrap().gesture = uuid::Uuid::new_v4().to_string();
    assert!(!drag.compatible(&s));
}
#[gpui::test]
fn rendered_staged_drag_previews_motion_and_sends_final_cells_on_release(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Cols);
        view.browser_state.resize_gesture_supported = true;
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    let (_grid, width) = view.read_with(cx, |view, _| {
        (
            view.input_geometry.unwrap().0,
            view.input_cell_width.unwrap(),
        )
    });
    let start = view.read_with(cx, |v, _| v.test_cell_point(5.5, 2.));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    view.update(cx, |view, cx| view.flush_resize_gesture(cx));
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::ResizeGesture {
            update: gesture::Update::Begin { .. },
            ..
        }
    ));
    let moved = start + point(px(2. * width), px(0.));
    cx.simulate_mouse_move(moved, Some(MouseButton::Left), Modifiers::default());
    view.update(cx, |view, cx| view.flush_resize_gesture(cx));
    assert!(
        receiver.try_recv().is_err(),
        "pointer motion must not reflow the terminal"
    );
    view.read_with(cx, |view, _| assert!(view.divider.is_some()));
    cx.simulate_mouse_up(moved, MouseButton::Left, Modifiers::default());
    view.update(cx, |view, cx| view.flush_resize_gesture(cx));
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::ResizeGesture {
            update: gesture::Update::Release { cells: 7 },
            ..
        }
    ));
    assert!(receiver.try_recv().is_err());
}

#[test]
fn healthy_idle_gesture_outlives_ten_seconds_but_stalled_transport_is_bounded() {
    let mut s = state(Axis::Cols);
    s.resize_gesture_supported = true;
    let drag = Drag::begin(
        &s,
        bounds(),
        10.,
        crate::terminal::CELL_HEIGHT,
        point_at(5.5, 2.),
    )
    .unwrap();
    let mut owner = Owner::default();
    owner.begin(&drag);
    let (sender, receiver) = mpsc::sync_channel(1);
    let now = std::time::Instant::now();
    owner.flush_at(&sender, true, true, now);
    receiver.try_recv().unwrap();
    s.resize_gesture = Some(gesture::Ack {
        gesture: drag.gesture.clone().unwrap(),
        id: "a".into(),
        axis: Axis::Cols,
        phase: gesture::Phase::Dragging,
        revision: 1,
        token: s.resize_token.clone(),
        cells: 5,
    });
    owner.observe(&s);
    owner.offer(8, false); // A healthy local preview is not a stalled transport.
    assert!(!owner.flush_at(
        &sender,
        true,
        true,
        now + std::time::Duration::from_secs(60)
    ));
    assert!(owner.busy());
    assert!(receiver.try_recv().is_err());
    let mut stalled = Owner::default();
    stalled.begin(&drag);
    sender
        .try_send(browser::Command::Home { request: 99 })
        .ok()
        .unwrap();
    assert!(stalled.flush_at(
        &sender,
        true,
        true,
        now + std::time::Duration::from_secs(13)
    ));
    assert!(!stalled.busy());
}

mod canonical_cases;
mod font_metrics;

#[gpui::test]
fn painted_cards_fill_the_canvas_edges_and_follow_a_divider_preview(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::pane_cards::render::painted;
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Cols);
        view.browser_state.resize_gesture_supported = true;
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    receiver.try_iter().for_each(drop);
    let (canvas, width) = view.read_with(cx, |view, _| {
        (
            view.input_geometry.unwrap().0,
            view.input_cell_width.unwrap(),
        )
    });
    let card = |id: &str| {
        painted::cards()
            .into_iter()
            .find(|(card, _)| card == id)
            .unwrap()
            .1
    };
    let (a, b) = (card("a"), card("b"));
    // In window coordinates: the left card starts at the canvas's left and
    // top edges, both cards end at its bottom edge (the last row), and the
    // right card ends at its right edge (the last column).
    assert_eq!(a.origin, canvas.origin);
    assert_eq!(a.bottom(), canvas.bottom());
    assert_eq!(b.bottom(), canvas.bottom());
    assert_eq!(b.right(), canvas.right());
    assert!(a.right() < b.left());
    // Each header, and the controls it right-aligns, spans its painted card.
    for (card, header) in [(a, "pane-card-header:a"), (b, "pane-card-header:b")] {
        let header = cx.debug_bounds(header).unwrap();
        assert_eq!((header.left(), header.right()), (card.left(), card.right()));
    }
    // Dragging the divider two cells right moves the cards with the preview.
    let start = view.read_with(cx, |v, _| v.test_cell_point(5.5, 2.));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    let moved = start + point(px(2. * width), px(0.));
    cx.simulate_mouse_move(moved, Some(MouseButton::Left), Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(view.read_with(cx, |v, _| v.divider_content_preview().is_some()));
    let (a2, b2) = (card("a"), card("b"));
    assert_eq!(a2.right(), a.right() + px(2. * width));
    assert_eq!(b2.left(), b.left() + px(2. * width));
    assert_eq!(b2.right(), canvas.right());
    cx.simulate_mouse_up(moved, MouseButton::Left, Modifiers::default());
}

/// Two panes meet at one 1 pt line, and the strip that takes a press is wider
/// (#1028). The line is held in its stronger ink while its divider moves; with
/// more contrast each pane has an outline instead.
#[gpui::test]
fn panes_meet_at_one_line_that_takes_a_wider_press(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::pane_cards::render::{Lines, painted};
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Cols);
        view.browser_state.resize_gesture_supported = true;
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let cards = painted::cards();
    let card = |id: &str| cards.iter().find(|(card, _)| card == id).unwrap().1;
    let (a, b) = (card("a"), card("b"));
    let near = |x: Pixels, y: f32| (f32::from(x) - y).abs() < 0.01;
    assert!(near(b.left() - a.right(), 1.), "{a:?} {b:?}");
    let [line] = painted::lines()[..] else {
        panic!("one line between two panes");
    };
    assert!(near(line.size.width, 1.), "{line:?}");
    assert_eq!(
        (line.right(), line.top(), line.bottom()),
        (b.left(), b.top(), b.bottom())
    );
    let grab = cx.debug_bounds("pane-card-line-rest").unwrap();
    assert!(
        (grab.center().x - line.center().x).abs() <= px(0.5),
        "{grab:?} {line:?}"
    );
    const { assert!(crate::lattice::size::DIVIDER_GRAB >= 9.) };
    // The stronger line stands out from the one at rest in either appearance.
    view.read_with(cx, |v, _| {
        let palette = crate::tmux_snapshot::design::palette(&v.theme());
        let lines = Lines::of(&v.theme(), &palette);
        let ratio = |ink| bezel_theme::contrast_ratio(ink, palette.terminal_bg);
        assert!(ratio(lines.strong) > ratio(lines.rest));
        assert_eq!(lines.rest.a, 1.);
    });
    // 4 pt beside the line still takes the press.
    let row = view.read_with(cx, |v, _| v.test_cell_point(5.5, 2.)).y;
    let press = point(line.center().x + px(4.), row);
    cx.simulate_mouse_down(press, MouseButton::Left, Modifiers::default());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(view.read_with(cx, |v, _| v.divider.is_some()));
    assert!(cx.debug_bounds("pane-card-line-held").is_some());
    cx.simulate_mouse_up(press, MouseButton::Left, Modifiers::default());
    view.update(cx, |v, cx| {
        assert!(!v.outlines());
        v.chrome.force_contrast(true);
        assert!(v.outlines());
        cx.notify();
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(painted::lines().is_empty(), "outlines, not lines between");
    assert_eq!(painted::cards().len(), 2);
}

/// A divider drag in progress rules out a pane drag from a header press
/// (review of #364).
#[gpui::test]
fn a_divider_drag_rules_out_a_pane_drag(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Cols);
        view.browser_state.pane_actions = Some(browser::PaneActions {
            token: "actions".into(),
            id: "a".into(),
            zoomed: false,
        });
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let press = MouseDownEvent {
        button: MouseButton::Left,
        position: cx.debug_bounds("pane-card-header:a").unwrap().center(),
        modifiers: Modifiers::default(),
        click_count: 1,
        first_mouse: false,
    };
    view.update(cx, |view, cx| {
        view.pane_move_press("a", &press, cx);
        assert!(
            view.pointer.moving.gesture.is_some(),
            "control: a drag can start"
        );
        view.pointer.moving.gesture = None;
        assert!(view.begin_divider(view.test_cell_point(5.5, 2.), cx));
        view.pane_move_press("a", &press, cx);
        assert!(view.pointer.moving.gesture.is_none());
    });
}

/// An owner mid-gesture, for tests outside the divider (#714's tick).
pub(in crate::tmux_snapshot) fn busy_owner() -> Owner {
    let mut s = state(Axis::Cols);
    s.resize_gesture_supported = true;
    let drag = Drag::begin(
        &s,
        bounds(),
        10.,
        crate::terminal::CELL_HEIGHT,
        point_at(5.5, 2.),
    )
    .unwrap();
    let mut owner = Owner::default();
    owner.begin(&drag);
    owner
}

/// Reader panes follow a divider drag's preview on every frame, as their
/// cards do, not the grid tmux has yet to answer with.
#[gpui::test]
fn reader_panes_follow_a_divider_preview(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::pane_cards::{PAD, render::painted};
    use crate::tmux_snapshot::reader::{Published, Status};
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state = state(Axis::Cols);
        view.browser_state.resize_gesture_supported = true;
        for (pane, generation) in [("a", 1), ("b", 2)] {
            view.browser_state.readers.insert(
                pane.into(),
                Arc::new(Published {
                    name: format!("{pane}.md"),
                    folder: "docs".into(),
                    status: Status::Ready,
                    doc: Some(Arc::new(bezel_markdown::parse("# Notes\n\nbody\n"))),
                    lossy: false,
                    generation,
                }),
            );
        }
        view.frame = view.browser_state.frame.clone();
        view.painted_frame = view.frame.clone();
        view
    });
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let width = view.read_with(cx, |view, _| view.input_cell_width.unwrap());
    let card = |id: &str| {
        painted::cards()
            .into_iter()
            .find(|(card, _)| card == id)
            .unwrap()
            .1
    };
    let start = view.read_with(cx, |v, _| v.test_cell_point(5.5, 2.));
    cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
    for step in 1..=3 {
        let moved = start + point(px(step as f32 * width), px(0.));
        cx.simulate_mouse_move(moved, Some(MouseButton::Left), Modifiers::default());
        cx.update(|window, cx| window.draw(cx).clear(cx));
        assert!(view.read_with(cx, |v, _| v.divider_content_preview().is_some()));
        let (a, b) = (card("a"), card("b"));
        let reader_a = cx.debug_bounds("reader:a").unwrap();
        let reader_b = cx.debug_bounds("reader:b").unwrap();
        // Layout rounds an edge to the device pixel; a lag is whole cells.
        let near = |x: Pixels, y: Pixels| (x - y).abs() <= px(0.5);
        assert!(
            near(reader_a.right(), a.right() - px(PAD)),
            "step {step}: {reader_a:?} in {a:?}"
        );
        assert!(
            near(reader_b.left(), b.left() + px(PAD)),
            "step {step}: {reader_b:?} in {b:?}"
        );
        assert!(
            near(reader_b.right(), b.right() - px(PAD)),
            "step {step}: {reader_b:?} in {b:?}"
        );
    }
}

/// A held divider ends however its mouse-up is lost, so tmux still hears of
/// the window's size (#1028).
#[gpui::test]
fn a_divider_drag_never_outlives_its_button(cx: &mut TestAppContext) {
    #[derive(Clone, Copy, Debug)]
    enum Lost {
        Focus,
        Home,
        Session,
        SidebarHidden,
        WindowResized,
        OverSidebar,
        OutsideWindow,
    }
    for gesture in [false, true] {
        for lost in [
            Lost::Focus,
            Lost::Home,
            Lost::Session,
            Lost::SidebarHidden,
            Lost::WindowResized,
            Lost::OverSidebar,
            Lost::OutsideWindow,
        ] {
            let (sender, _receiver) = mpsc::sync_channel(64);
            let (view, cx) = cx.add_window_view(|window, cx| {
                let mut view = make_view(window, cx, sender);
                view.browser_state = state(Axis::Cols);
                view.browser_state.resize_gesture_supported = gesture;
                view.frame = view.browser_state.frame.clone();
                view.painted_frame = view.frame.clone();
                view
            });
            cx.simulate_resize(size(px(900.), px(600.)));
            cx.update(|window, cx| window.draw(cx).clear(cx));
            cx.update(|window, cx| window.draw(cx).clear(cx));
            let start = view.read_with(cx, |v, _| v.test_cell_point(5.5, 2.));
            cx.simulate_mouse_down(start, MouseButton::Left, Modifiers::default());
            cx.simulate_mouse_move(
                start + point(px(20.), px(0.)),
                Some(MouseButton::Left),
                Modifiers::default(),
            );
            cx.update(|window, cx| window.draw(cx).clear(cx));
            let held = |cx: &mut VisualTestContext| view.read_with(cx, |v, _| v.divider.is_some());
            assert!(held(cx), "{lost:?}");
            let mut release = start;
            // Whether it ends at once, with the button still down.
            let at_once = matches!(lost, Lost::Focus | Lost::Home | Lost::Session);
            match lost {
                // What the window's activation observer calls.
                Lost::Focus => view.update(cx, |view, cx| view.activation_changed(false, cx)),
                Lost::Home | Lost::Session => cx.update(|window, cx| {
                    use crate::tmux_snapshot::browser_ui::Selection;
                    let to = match lost {
                        Lost::Home => Selection::Home,
                        _ => Selection::Session("session-b".into()),
                    };
                    view.update(cx, |view, cx| view.select(to, window, cx));
                }),
                Lost::SidebarHidden => cx.simulate_keystrokes("f10"),
                Lost::WindowResized => cx.simulate_resize(size(px(700.), px(500.))),
                Lost::OverSidebar => release = point(px(40.), px(300.)),
                Lost::OutsideWindow => release = point(px(-50.), px(900.)),
            }
            cx.update(|window, cx| window.draw(cx).clear(cx));
            if at_once {
                assert!(!held(cx), "{lost:?}, still held");
            }
            cx.simulate_mouse_up(release, MouseButton::Left, Modifiers::default());
            assert!(!held(cx), "{lost:?}, gesture {gesture}");
        }
    }
}
