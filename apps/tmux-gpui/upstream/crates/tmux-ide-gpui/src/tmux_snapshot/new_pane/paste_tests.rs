//! Text the picker runs is exactly the text the user gave it (#922 check):
//! a long paste runs whole or is refused whole, never cut; a paste with a
//! line break is refused, so nothing runs before the user's Return.
use super::*;
use gpui::ClipboardItem;

fn paste(cx: &mut VisualTestContext, text: &str) {
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string(text.to_owned())));
    cx.simulate_keystrokes("cmd-v");
}

/// A command `len` characters long, as one line.
fn command(len: usize) -> String {
    let mut text = "rm -rf /tmp/build/".to_owned();
    while text.chars().count() < len {
        text.push_str("segment/");
    }
    text.chars().take(len).collect()
}

fn ran(receiver: &std::sync::mpsc::Receiver<browser::Command>) -> Vec<String> {
    inputs(receiver)
}

#[gpui::test]
fn a_long_paste_runs_exactly_as_pasted(cx: &mut TestAppContext) {
    for len in [200, 300, 4000] {
        let mut open = window(cx);
        split_and_land(&mut open, "cmd-d");
        let Open {
            view, receiver, cx, ..
        } = open;
        receiver.try_iter().for_each(drop);
        let text = command(len);
        paste(cx, &text);
        assert_eq!(
            picker(&view, cx).unwrap().0,
            text,
            "{len}: the picker shows it all"
        );
        cx.simulate_keystrokes("enter");
        draw(cx);
        assert_eq!(
            ran(&receiver),
            vec![
                format!("pane-b:Text({text:?})"),
                r#"pane-b:Key("Enter")"#.to_owned()
            ],
            "{len}"
        );
    }
}

/// Past the picker's limit a paste is refused whole: Run never offers a
/// command cut short.
#[gpui::test]
fn a_paste_past_the_limit_is_refused_whole(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("l s space");
    paste(cx, &command(5000));
    assert_eq!(picker(&view, cx).unwrap().0, "ls ", "nothing of it is kept");
    cx.simulate_keystrokes("enter");
    draw(cx);
    assert_eq!(
        ran(&receiver),
        vec![
            r#"pane-b:Text("ls")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ]
    );
}

/// A paste with a line break runs nothing and is not joined into one line:
/// it is refused, early or in the open picker. A tab reads as a space.
#[gpui::test]
fn a_paste_with_a_line_break_is_refused(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    for text in ["echo one\nrm -rf /tmp/x", "echo one\r\necho two", "make\n"] {
        paste(cx, text);
        assert_eq!(picker(&view, cx).unwrap().0, "", "{text:?}");
    }
    assert_eq!(ran(&receiver), Vec::<String>::new(), "nothing ran");
    paste(cx, "make\ttest");
    assert_eq!(picker(&view, cx).unwrap().0, "make test");

    // Typed before the picker shows: the same.
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    paste(cx, "echo one\nrm -rf /tmp/x");
    cx.simulate_keystrokes("l s");
    split_lands(&view, cx);
    assert_eq!(picker(&view, cx).unwrap().0, "ls");
    assert_eq!(ran(&receiver), Vec::<String>::new());
}
