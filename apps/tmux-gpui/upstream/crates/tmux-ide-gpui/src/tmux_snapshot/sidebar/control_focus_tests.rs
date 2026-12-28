use super::*;

#[gpui::test]
fn chrome_tab_is_opt_in_skips_unavailable_controls_and_acts_once(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.browser_state.request = 7);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("tab");
    view.read_with(cx, |view, _| assert!(!view.sidebar_keyboard.active));
    assert!(
        matches!(receiver.try_recv().unwrap(), browser::Command::Input {
        request: 7, input: crate::tmux_snapshot::keys::Input::Key(key), ..
    } if key == "Tab")
    );
    assert!(receiver.try_recv().is_err());
    // Sessions, machines, then settings: the theme button (2) waits for an
    // appearance, so Tab skips it.
    cx.simulate_keystrokes("ctrl-g tab tab tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[3].is_focused(window));
        });
    });
    cx.simulate_keystrokes("shift-tab shift-tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[0].is_focused(window));
        });
    });
    // Enter on Switch session opens the switcher once and sends nothing.
    cx.simulate_keystrokes("enter");
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    assert!(view.read_with(cx, |view, _| view.picker.is_some()));
    assert!(receiver.try_recv().is_err());
}

#[gpui::test]
fn chrome_focus_wraps_and_hiding_sidebar_retires_it(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            view.browser_state.request = 7;
            view.input_interrupted = true;
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    // The width handle is the last stop (#1028). No local session can start:
    // before it comes search, not +.
    cx.simulate_keystrokes("ctrl-g shift-tab shift-tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[6].is_focused(window));
        });
    });
    cx.simulate_keystrokes("tab tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(
                view.sidebar_keyboard
                    .focus
                    .as_ref()
                    .unwrap()
                    .is_focused(window)
            );
        });
    });
    let width_before = view.read_with(cx, |view, _| view.input_geometry.unwrap().0.size.width);
    // The width handle, search, Home, then the show/hide toggle.
    cx.simulate_keystrokes("shift-tab shift-tab shift-tab shift-tab space");
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("space").unwrap(),
    });
    cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_hidden);
            assert_eq!(
                view.input_geometry.unwrap().0.size.width,
                width_before + px(lattice::size::SIDEBAR)
            );
            assert!(!view.sidebar_keyboard.active);
            assert!(view.terminal_focus.is_focused(window));
            assert!(view.input_interrupted);
        });
    });
    assert!(
        receiver.try_recv().is_err(),
        "sidebar geometry must wait for the same-window quiet interval"
    );
    let expected = view.update(cx, |view, _| {
        use crate::tmux_snapshot::geometry;
        let (cols, rows) = view.test_fitted_grid();
        let fit = geometry::Fit {
            request: view.browser_request,
            cols,
            rows,
            pixels: view.graphics.cell_pixels.get().unwrap(),
        };
        assert!(
            view.fit_settle.ready(
                fit,
                view.last_resize,
                false,
                geometry::fit_now() + std::time::Duration::from_millis(151),
            ),
            "renderer must already have scheduled this exact pending fit"
        );
        view.fit_settle.clear();
        assert!(!view.fit_settle.ready(
            fit,
            view.last_resize,
            false,
            geometry::fit_now() - std::time::Duration::from_millis(151),
        ));
        assert!(view.fit_settle.due(geometry::fit_now()));
        (cols, rows)
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let commands: Vec<_> = receiver.try_iter().collect();
    assert_eq!(commands.len(), 1);
    assert!(
        matches!(&commands[0], browser::Command::Input { input_target: None,
        request: 7, id, input: crate::tmux_snapshot::keys::Input::Resize { cols, rows, .. },
    } if id == "pane-a" && (*cols, *rows) == expected),
        "hiding the sidebar may resize the same pane, never send a key or select a session"
    );
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(
        receiver.try_recv().is_err(),
        "settled geometry is sent only once"
    );
}

#[gpui::test]
fn stale_control_keyup_does_not_refresh_or_select_a_session(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.browser_state.request = 7);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("ctrl-g tab tab enter");
    cx.update(|_, cx| view.update(cx, |view, _| view.browser_request += 1));
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    assert!(receiver.try_recv().is_err());
    cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        view.read_with(cx, |view, _| {
            assert!(!view.sidebar_keyboard.active);
            assert!(view.terminal_focus.is_focused(window));
        });
    });
}

#[gpui::test]
fn home_and_search_are_tab_stops_after_the_toggle(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.browser_state.request = 7);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    // Rows, the width handle, then search: Enter opens the session browser.
    cx.simulate_keystrokes("ctrl-g shift-tab shift-tab enter");
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    assert!(view.read_with(cx, |view, _| view.picker.is_some()));
    assert!(receiver.try_recv().is_err());
    cx.simulate_keystrokes("escape");
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(view.read_with(cx, |view, _| view.picker.is_none()));
    // Home is the stop before search: Enter goes home.
    cx.simulate_keystrokes("ctrl-g shift-tab shift-tab shift-tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[5].is_focused(window));
        });
    });
    cx.simulate_keystrokes("enter");
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::Home { request: 8 }
    ));
    assert!(receiver.try_recv().is_err());
}

#[gpui::test]
fn modal_between_control_keydown_and_keyup_preserves_picker_and_blocks_refresh(
    cx: &mut TestAppContext,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.browser_state.request = 7);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("ctrl-g tab tab enter");
    cx.update(|window, cx| view.update(cx, |view, cx| view.open_picker(window, cx)));
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    assert!(receiver.try_recv().is_err());
    cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        view.read_with(cx, |view, _| {
            assert!(view.picker.is_some());
            assert!(!view.terminal_focus.is_focused(window));
        });
    });
}

#[gpui::test]
fn pointer_footer_remains_available_while_terminal_presence_is_pending(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            view.browser_state.request = 7;
            view.presence = Presence::new(true);
            assert!(!view.presence.ready());
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    // The commands palette, where Refresh sessions now lives, still opens.
    let bounds = cx.debug_bounds("open-commands").unwrap();
    cx.simulate_click(bounds.center(), Modifiers::default());
    assert!(view.read_with(cx, |view, _| view.picker.is_some()));
    assert!(receiver.try_recv().is_err());
}

#[gpui::test]
fn chrome_escape_and_home_navigation_retire_control_focus(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.input_interrupted = true);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("ctrl-g tab escape");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(!view.sidebar_keyboard.active);
            assert!(view.terminal_focus.is_focused(window));
            assert!(view.input_interrupted);
        });
    });
    assert!(receiver.try_recv().is_err());
    cx.simulate_keystrokes("ctrl-g tab f1");
    cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        view.read_with(cx, |view, _| {
            assert_eq!(view.browser_state.surface, browser::Surface::Home);
            assert!(!view.sidebar_keyboard.active);
            assert!(view.terminal_focus.is_focused(window));
        });
    });
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::Home { request: 8 }
    ));
    assert!(receiver.try_recv().is_err());
}

#[gpui::test]
fn lost_theme_readiness_returns_chrome_focus_to_rows(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            view.browser_state.appearance = Some(
                serde_json::from_value(serde_json::json!({
                    "selected":"dark", "system":"dark", "error":null,
                    "theme":{"canvas":1,"background":2,"foreground":3,"cursor":4,"surface":5,
                        "active":6,"muted":7,"accent":8,"palette":vec![9;256]},
                    "options":[{"id":"dark","name":"Dark"}]
                }))
                .unwrap(),
            );
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("ctrl-g tab tab tab");
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[2].is_focused(window));
            view.browser_state.appearance = None;
        });
        window.draw(cx).clear(cx);
        view.read_with(cx, |view, _| {
            assert!(
                view.sidebar_keyboard
                    .focus
                    .as_ref()
                    .unwrap()
                    .is_focused(window)
            );
            assert!(view.sidebar_keyboard.active);
        });
    });
    assert!(receiver.try_recv().is_err());
}

/// Enter on a footer control acts once (#355 review): Switch machine sends
/// exactly one machine-list read, and its keyup sends nothing more.
#[gpui::test]
fn enter_on_switch_machine_sends_exactly_one_command(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| view.browser_state.request = 7);
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    // Sessions, then machines.
    cx.simulate_keystrokes("ctrl-g tab tab");
    cx.update(|window, cx| {
        view.read_with(cx, |view, _| {
            assert!(view.sidebar_keyboard.controls.as_ref().unwrap()[1].is_focused(window));
        });
    });
    cx.simulate_keystrokes("enter");
    cx.simulate_event(KeyUpEvent {
        layout: None,
        keystroke: Keystroke::parse("enter").unwrap(),
    });
    let commands: Vec<_> = receiver.try_iter().collect();
    assert_eq!(commands.len(), 1, "{:?}", commands.len());
    assert!(matches!(commands[0], browser::Command::Machines { .. }));
}

/// The keyboard's outline in the sidebar shows over the frost, whatever the
/// desktop: moved from the panes' grey where that is too faint (#1076).
#[gpui::test]
fn the_keyboards_outline_shows_on_the_frosted_sidebar(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::{appearance::Appearance, design};
    #[derive(serde::Deserialize)]
    struct Preset {
        id: String,
        dark: crate::tmux_snapshot::appearance::Colors,
    }
    let presets: Vec<Preset> =
        serde_json::from_str(include_str!("../appearance/catalog.json")).unwrap();
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    let mut moved = 0;
    for Preset { id, dark } in presets {
        let appearance = Appearance {
            selected: "preset".into(),
            system: crate::tmux_snapshot::appearance::System::Dark,
            theme: dark,
            options: Vec::new(),
            error: None,
            light: crate::tmux_snapshot::appearance::native::DEFAULT_LIGHT.into(),
            dark: crate::tmux_snapshot::appearance::native::DEFAULT_DARK.into(),
        };
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.browser_state.appearance = Some(appearance);
                cx.notify();
            });
            window.draw(cx).clear(cx);
        });
        cx.simulate_keystrokes("ctrl-g tab");
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let theme = view.read_with(cx, |view, _| view.theme());
        let panes = design::palette(&theme).ring;
        let want: Hsla = rgb(design::row_mark(&theme, u32::from(Rgba::from(panes)) >> 8)).into();
        moved += usize::from(want != panes);
        let left = cx.debug_bounds("tmux-sidebar-footer-left").unwrap();
        let drawn = cx.update(|window, _| {
            let left = left.scale(window.scale_factor());
            let quads = window.painted_quads().into_iter();
            quads
                .filter(|quad| left.intersects(&quad.bounds) && quad.border_widths.top.0 > 0.)
                .map(|quad| quad.border_color)
                .filter(|color| !color.is_transparent())
                .collect::<Vec<_>>()
        });
        assert_eq!(drawn, [want], "{id}");
        cx.simulate_keystrokes("escape");
    }
    assert!(moved > 0, "in some theme the panes' grey is too faint here");
}
