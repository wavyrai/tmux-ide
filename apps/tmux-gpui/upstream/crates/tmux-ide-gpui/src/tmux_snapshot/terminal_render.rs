//! The terminal pane's render: the canvas that paints the grid, cards,
//! images and native surfaces, with the pane overlays above it.
use super::*;
use crate::terminal_painter::{CellPixels, ImageTarget, PlacedImages};

impl SnapshotView {
    pub(super) fn terminal_render(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = self.theme();
        self.prepare_terminal_font();
        let font = self.terminal_font.config.font();
        let height = self.terminal_height();
        let font_revision = self.terminal_font.revision;
        let width = self.painter.borrow_mut().cell_width(&font, window, cx);
        let painter = self.painter.clone();
        let separator = controls::separator(&theme);
        // A reference to the selection's highlights, never a copy (none
        // without a selection).
        let highlights = self.selection.as_ref().map(|s| s.highlights.clone());
        let entity = cx.entity();
        // Browse publications carry placements per frame; static files once.
        let kitty_scene = if self.browsing {
            self.graphics.store.scene(&self.browser_state.graphics)
        } else {
            self.graphics
                .store
                .scene(&self.graphics.placements.borrow())
        };
        let kitty_store = self.graphics.store.clone();
        let kitty_cell_pixels = self.graphics.cell_pixels.clone();
        let bezel = bezel_theme::Theme::of(cx).clone();
        let Some(frame) = self.frame.clone() else {
            let (title, hint) = if self.browsing && self.browser_commands.is_some() {
                (
                    "No pane selected",
                    "Select a session and pane. If the connection is unavailable, refresh sessions to reconnect.",
                )
            } else {
                (
                    "Waiting for a pane",
                    "If the connection was lost, reopen Tmux IDE to reconnect.",
                )
            };
            return shell::empty_pane(&bezel, title, hint).into_any_element();
        };
        #[cfg(target_os = "macos")]
        let native_surfaces = self
            .browser_state
            .native_surfaces
            .as_ref()
            .filter(|(source, surfaces)| source.same(&frame) && surfaces.len() <= 8)
            .map(|(_, surfaces)| surfaces.clone())
            .unwrap_or_default();
        let resize_preview = self.divider_content_preview();
        let cards = self.card_layout(width);
        let card_surfaces = self.card_surfaces(width);
        let painted_gutters = (cards.is_some()
            && resize_preview.is_none()
            && hit_regions::is_painted(Some(&frame), self.browser_state.frame.as_ref()))
        .then(|| divider::paint::Painted::capture(&self.browser_state, width, height))
        .flatten();
        div()
            .relative()
            .size_full()
            // Cards own their opaque surfaces; gutters expose the shell material.
            .when(cards.is_none(), |terminal| terminal.bg(bezel.terminal_bg))
            .overflow_hidden()
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, (), window, cx| {
                        if let Some(surfaces) = &card_surfaces {
                            surfaces.paint(bounds, window);
                        }
                        if entity.read(cx).terminal_font.revision != font_revision {
                            return;
                        }
                        entity.update(cx, |view, cx| {
                            view.glide_cursor(&painter, &frame, &resize_preview, window, cx);
                            if view.browsing
                                // Platform text delivery is not input authority. Keep it
                                // installed across focus loss so the first returning commit
                                // reaches the bounded admission gate before the next repaint.
                                && ((view.presence.ready() && view.browser_state.input_ready)
                                    || view.pending_input_ready()
                                    || view.browser_state.native_focus_target.is_some())
                                && !view.browser_state.retained_preview
                                && view.selection.is_none()
                                && view.divider.is_none()
                                && !view.resize_gesture.busy()
                                && view.picker.is_none()
                                && view.pane_actions.is_none()
                                && view.new_session.is_none()
                                && view.about.is_none()
                            {
                                window.handle_input(
                                    &view.terminal_focus,
                                    crate::input::ViewInputHandler::new(bounds, cx.entity()),
                                    cx,
                                );
                            }
                            let cursor = frame.view().cursor();
                            let origin = bounds.origin
                                + point(
                                    px(width * cursor.map_or(0., |c| f32::from(c.x))),
                                    px(height * cursor.map_or(0., |c| f32::from(c.y))),
                                );
                            let origin = cards.as_ref().map_or(origin, |layout| {
                                bounds.origin
                                    + layout.cursor(
                                        cursor.map_or(0, |c| c.x),
                                        cursor.map_or(0, |c| c.y),
                                    )
                            });
                            let cursor_bounds = Bounds::new(origin, size(px(width), px(height)));
                            view.record_canvas(bounds, cursor_bounds, cx);
                            view.input_cell_width = Some(width);
                            // A translated preview is not evidence that canonical
                            // hit coordinates are on screen, including after cancel.
                            view.painted_frame = resize_preview.is_none().then(|| frame.clone());
                            view.resize_gesture
                                .record_painted_gutters(painted_gutters.clone());
                            view.record_painted_focus();
                            if let Some((cols, rows)) = geometry::cell_grid(
                                f32::from(
                                    bounds.size.width
                                        - cards.as_ref().map_or(px(0.), |l| l.overhead().width),
                                ),
                                f32::from(
                                    bounds.size.height
                                        - cards.as_ref().map_or(px(0.), |l| l.overhead().height),
                                ),
                                width,
                                height,
                            ) {
                                let desired = (view.browser_request, cols, rows);
                                let scale = window.scale_factor();
                                let cell_pixels = (
                                    (width * scale).round().max(1.) as u32,
                                    (height * scale).round().max(1.) as u32,
                                    (width * scale * 1000.).round().clamp(1000., 1024000.) as u32,
                                    (height * scale * 1000.).round().clamp(1000., 1024000.) as u32,
                                );
                                let pixels_changed =
                                    view.graphics.cell_pixels.get() != Some(cell_pixels);
                                if view.browsing
                                    && view.presence.ready()
                                    && view.browser_state.input_ready
                                    && !view.browser_state.retained_preview
                                    && view.selection.is_none()
                                    && view.divider.is_none()
                                    && view.picker.is_none()
                                    && view.pane_actions.is_none()
                                    && view.new_session.is_none()
                                    && view.fit_settle.ready(
                                        geometry::Fit {
                                            request: desired.0,
                                            cols,
                                            rows,
                                            pixels: cell_pixels,
                                        },
                                        view.last_resize,
                                        pixels_changed,
                                        geometry::fit_now(),
                                    )
                                    && let (Some(sender), Some(id)) =
                                        (&view.browser_commands, &view.browser_state.selected_pane)
                                {
                                    let command = browser::Command::Input {
                                        input_target: None,
                                        request: view.browser_request,
                                        id: id.clone(),
                                        input: keys::Input::Resize {
                                            cols,
                                            rows,
                                            cell_width: Some(cell_pixels.0),
                                            cell_height: Some(cell_pixels.1),
                                            cell_width_milli: Some(cell_pixels.2),
                                            cell_height_milli: Some(cell_pixels.3),
                                        },
                                    };
                                    if sender.try_send(command).is_ok() {
                                        view.capture_viewport_input(cols, rows);
                                        view.last_resize = Some(desired);
                                        view.fit_settle.clear();
                                        view.graphics.cell_pixels.set(Some(cell_pixels));
                                    }
                                }
                            } else {
                                view.fit_settle.clear();
                            }
                            view.observe_window_size(&frame, cx.background_executor().now());
                            view.observe_images_lost(cx.background_executor().now());
                        });
                        if let Some(preview) = &resize_preview
                            && cards.is_none()
                        {
                            kitty_store.with_images(|images| {
                                preview.paint(
                                    &mut painter.borrow_mut(),
                                    frame.view(),
                                    bounds,
                                    width,
                                    height,
                                    &font,
                                    separator,
                                    (!kitty_scene.is_empty()).then_some(PlacedImages {
                                        placements: &kitty_scene,
                                        images,
                                        target: ImageTarget::Main,
                                        cell_pixels: kitty_cell_pixels.get().map(
                                            |(width, height, _, _)| CellPixels {
                                                width,
                                                height,
                                                scale: window.scale_factor(),
                                            },
                                        ),
                                    }),
                                    window,
                                    cx,
                                );
                            });
                            return;
                        }
                        let rails = entity.update(cx, |view, _| {
                            if !hit_regions::is_painted(
                                Some(&frame),
                                view.browser_state.frame.as_ref(),
                            ) {
                                return Vec::new();
                            }
                            let mut cells: Vec<_> = view
                                .browser_state
                                .regions
                                .iter()
                                .flat_map(|pane| {
                                    hit_regions::separator_cells(
                                        &pane.id,
                                        &view.browser_state.regions,
                                        &frame,
                                        &view.browser_state.panes,
                                    )
                                })
                                .collect();
                            // Shared edges paint once, independent of which pane is selected.
                            cells.sort_unstable_by_key(|cell| (cell.col, cell.row, cell.vertical));
                            cells.dedup();
                            cells
                        });
                        let paint_ok = kitty_store.with_images(|images| {
                            if let Some(layout) = &cards {
                                let target =
                                    resize_preview.as_ref().map(|p| layout.reflow(&p.regions));
                                return target.as_ref().unwrap_or(layout).paint(
                                    &layout.regions,
                                    &mut painter.borrow_mut(),
                                    frame.view(),
                                    bounds,
                                    &font,
                                    highlights.as_deref().unwrap_or(&[]),
                                    (!kitty_scene.is_empty()).then_some(PlacedImages {
                                        placements: &kitty_scene,
                                        images,
                                        target: ImageTarget::Main,
                                        cell_pixels: kitty_cell_pixels.get().map(
                                            |(width, height, _, _)| CellPixels {
                                                width,
                                                height,
                                                scale: window.scale_factor(),
                                            },
                                        ),
                                    }),
                                    window,
                                    cx,
                                );
                            }
                            painter.borrow_mut().paint_view(
                                frame.view(),
                                bounds.origin,
                                Some(bounds.size),
                                width,
                                &font,
                                highlights.as_deref().unwrap_or(&[]),
                                &[],
                                None,
                                (!kitty_scene.is_empty()).then_some(PlacedImages {
                                    placements: &kitty_scene,
                                    images,
                                    target: ImageTarget::Main,
                                    cell_pixels: kitty_cell_pixels.get().map(
                                        |(width, height, _, _)| CellPixels {
                                            width,
                                            height,
                                            scale: window.scale_factor(),
                                        },
                                    ),
                                }),
                                window,
                                cx,
                            )
                        });
                        #[cfg(target_os = "macos")]
                        if paint_ok {
                            for surface in &native_surfaces {
                                if let Some(layout) = &cards {
                                    for r in &layout.regions {
                                        let mut clip = layout.content(r);
                                        clip.origin += bounds.origin;
                                        let translated = Bounds::new(
                                            bounds.origin + layout.translation(r),
                                            bounds.size,
                                        );
                                        window.with_content_mask(
                                            Some(ContentMask {
                                                bounds: clip.intersect(&bounds),
                                                ..Default::default()
                                            }),
                                            |window| {
                                                surface.paint(translated, width, height, window)
                                            },
                                        );
                                    }
                                } else {
                                    surface.paint(bounds, width, height, window);
                                }
                            }
                        }
                        entity.update(cx, |view, _| {
                            if view.selection.is_none()
                                && view.picker.is_none()
                                && view.pane_actions.is_none()
                                && view.new_session.is_none()
                                && view.divider.is_none()
                            {
                                renderer_probe::runtime::after_paint(
                                    &view.browser_state,
                                    &frame,
                                    (f32::from(
                                        bounds.size.width
                                            - cards.as_ref().map_or(px(0.), |l| l.overhead().width),
                                    ) / width)
                                        .floor()
                                        .max(0.) as u16,
                                    (f32::from(
                                        bounds.size.height
                                            - cards
                                                .as_ref()
                                                .map_or(px(0.), |l| l.overhead().height),
                                    ) / height)
                                        .floor()
                                        .max(0.) as u16,
                                    paint_ok,
                                );
                            }
                        });
                        window.with_content_mask(
                            Some(ContentMask {
                                bounds,
                                ..Default::default()
                            }),
                            |window| {
                                for cell in rails.iter().filter(|_| cards.is_none()) {
                                    let (x, y, w, h) = if cell.vertical {
                                        (
                                            f32::from(cell.col) * width,
                                            f32::from(cell.row) * height,
                                            width,
                                            height,
                                        )
                                    } else {
                                        (
                                            f32::from(cell.col) * width,
                                            (f32::from(cell.row) + 0.5) * height
                                                - height.min(1.) / 2.,
                                            width,
                                            height.min(1.),
                                        )
                                    };
                                    window.paint_quad(fill(
                                        Bounds::new(
                                            bounds.origin + point(px(x), px(y)),
                                            size(px(w), px(h)),
                                        ),
                                        separator,
                                    ));
                                }
                            },
                        );
                        entity.update(cx, |view, _| {
                            if let Some((grid, cursor)) = view.input_geometry {
                                painter.borrow().paint_composition(
                                    &view.marked,
                                    cursor.origin,
                                    grid,
                                    &font,
                                    window,
                                );
                            }
                        });
                    },
                )
                .size_full(),
            )
            .children(self.reader_overlays(width, window, cx))
            .children(self.pane_header_labels(width, cx))
            .children(self.pane_close_card(window, cx))
            .children(self.divider_handles(width))
            .children(self.lower_pane_header_controls(width, cx))
            .children(self.not_sent_toast(width, cx))
            .children(self.pane_move_layers(window, cx))
            .into_any_element()
    }
}
