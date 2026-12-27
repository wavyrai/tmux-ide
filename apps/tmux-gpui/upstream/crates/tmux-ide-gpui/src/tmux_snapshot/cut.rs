//! Text cut to a width, and no wider than what is left of it (#1028). GPUI's
//! `truncate` keeps the box it was given, so what follows a cut text stands
//! off by up to a letter.
use gpui::*;

/// `text`'s width on one line in `style`.
pub(super) fn width(text: &str, style: &TextStyle, window: &Window) -> Pixels {
    shape(text, style, window).width.ceil()
}

/// `text`, or as many of its characters as fit in `room` with "…" after them;
/// nothing where not one does.
pub(super) fn cut(text: &str, style: &TextStyle, room: Pixels, window: &Window) -> SharedString {
    let text = one_line(text);
    let line = shape(&text, style, window);
    if line.width.ceil() <= room {
        return text.into();
    }
    let mut end = line.index_for_x(room.max(px(0.))).unwrap_or(text.len());
    while let Some((start, _)) = text[..end].char_indices().next_back() {
        let shorter = format!("{}…", text[..end].trim_end());
        if width(&shorter, style, window) <= room {
            return shorter.into();
        }
        end = start;
    }
    SharedString::default()
}

fn shape(text: &str, style: &TextStyle, window: &Window) -> ShapedLine {
    let text = one_line(text);
    let run = style.to_run(text.len());
    let size = style.font_size.to_pixels(window.rem_size());
    window
        .text_system()
        .shape_line(text.into(), size, &[run], None)
}

fn one_line(text: &str) -> String {
    text.replace(|c: char| c.is_control(), " ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[gpui::test]
    fn a_cut_text_is_as_wide_as_what_is_left_of_it(cx: &mut TestAppContext) {
        let cx = cx.add_empty_window();
        cx.update(|window, _| {
            let style = window.text_style();
            let name = "Rate limiting\nfor é the upload route";
            let whole = width(name, &style, window);
            assert_eq!(
                cut(name, &style, whole, window),
                "Rate limiting for é the upload route"
            );
            let mut last = whole;
            for room in (0..f32::from(whole) as u32).rev() {
                let room = px(room as f32);
                let left = cut(name, &style, room, window);
                let wide = width(&left, &style, window);
                assert!(wide <= room && wide <= last, "{left:?} in {room:?}");
                assert!(left.is_empty() || left.ends_with('…'), "{left:?}");
                last = wide;
            }
            assert_eq!(cut(name, &style, px(0.), window), "");
        });
    }
}
