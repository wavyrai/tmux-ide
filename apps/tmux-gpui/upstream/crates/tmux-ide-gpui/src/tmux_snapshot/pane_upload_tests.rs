#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;
use crate::tmux_snapshot::chat::tests::{Open, draw, inputs, open};
use core::prelude::v1::test;
use gpui::{Entity, TestAppContext, VisualTestContext, point, px};
use std::sync::Mutex;

/// What the fake daemon got: one entry per upload, bytes and extension.
type Sent = Arc<Mutex<Vec<(Vec<u8>, Option<String>)>>>;

fn uploaded(path: &str, bytes: &[u8]) -> Uploaded {
    Uploaded {
        id: "0".repeat(64),
        path: path.into(),
        bytes: bytes.len() as u64,
        mime: "image/png".into(),
    }
}

/// A fake daemon that stores each upload as
/// `/home/me/.tmux-ide/uploads/<n>.<ext>`, or answers with `fail`.
fn fake(fail: Option<fn() -> UploadError>) -> (UploadFn, Sent) {
    let sent = Sent::default();
    let log = sent.clone();
    let upload: UploadFn = Arc::new(move |bytes: &[u8], extension: Option<&str>| {
        let mut log = log.lock().unwrap();
        log.push((bytes.to_vec(), extension.map(str::to_owned)));
        if let Some(fail) = fail {
            return Err(fail());
        }
        let path = format!(
            "/home/me/.tmux-ide/uploads/{}.{}",
            log.len(),
            extension.unwrap_or("png")
        );
        Ok(uploaded(&path, bytes))
    });
    (upload, sent)
}

/// A directory of its own under the system temp dir, removed when dropped.
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("pane-upload-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn png() -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(3, 2, image::Rgb([200, 10, 30]))
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}

fn tiff() -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(3, 2, image::Rgb([200, 10, 30]))
        .write_to(&mut bytes, image::ImageFormat::Tiff)
        .unwrap();
    bytes.into_inner()
}

fn window(
    cx: &mut TestAppContext,
    remote: bool,
    fail: Option<fn() -> UploadError>,
) -> (Open<'_>, Sent) {
    let open = open(cx, false);
    let (upload, sent) = fake(fail);
    open.cx.update(|_, cx| {
        open.view.update(cx, |view, cx| {
            view.pane_uploads.fake = Some((upload, remote));
            view.browser_state.remote_copy.machine = "devbox".into();
            cx.notify();
        })
    });
    (open, sent)
}

fn settle(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    draw(cx);
}

fn notice(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Option<String> {
    cx.update(|_, cx| {
        let now = cx.background_executor().now();
        view.read(cx).pane_uploads.notice(now).map(str::to_owned)
    })
}

#[gpui::test]
fn a_clipboard_image_is_uploaded_once_and_its_path_pasted(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    let bytes = png();
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            bytes.clone(),
        )))
    });
    cx.simulate_keystrokes("cmd-v");
    settle(cx);
    assert_eq!(*sent.lock().unwrap(), vec![(bytes, None)], "one upload");
    assert_eq!(
        inputs(&receiver),
        vec![r#"pane-a:Paste("/home/me/.tmux-ide/uploads/1.png ")"#.to_owned()],
        "the machine's path is pasted, once"
    );
    assert_eq!(notice(&view, cx), None);
}

#[gpui::test]
fn a_mac_tiff_screenshot_goes_up_as_png(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, None);
    let Open { receiver, cx, .. } = open;
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Tiff,
            tiff(),
        )))
    });
    cx.simulate_keystrokes("cmd-v");
    settle(cx);
    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    let (bytes, extension) = &sent[0];
    assert_eq!(*extension, None);
    let decoded = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .expect("the upload is a PNG")
        .to_rgb8();
    assert_eq!(decoded.dimensions(), (3, 2));
    assert_eq!(decoded.get_pixel(1, 1).0, [200, 10, 30]);
    assert_eq!(inputs(&receiver).len(), 1);
}

#[gpui::test]
fn text_paste_is_unchanged_and_uploads_nothing(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("echo hi".into())));
    cx.simulate_keystrokes("cmd-v");
    settle(cx);
    assert!(sent.lock().unwrap().is_empty());
    assert_eq!(
        inputs(&receiver),
        vec![r#"pane-a:Paste("echo hi")"#.to_owned()]
    );
    assert_eq!(notice(&view, cx), None);
}

#[gpui::test]
fn an_old_daemon_says_to_update_it_and_pastes_nothing(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, Some(|| UploadError::Unsupported));
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            png(),
        )))
    });
    cx.simulate_keystrokes("cmd-v");
    settle(cx);
    assert_eq!(sent.lock().unwrap().len(), 1);
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Update the daemon on devbox to paste images and files")
    );
    // The notice is drawn over the pane, then goes after a while.
    assert!(cx.debug_bounds("tmux-upload-notice").is_some(), "visible");
    cx.executor()
        .advance_clock(NOTICE_FOR + Duration::from_millis(10));
    cx.update(|_, cx| view.update(cx, |view, cx| view.tick_pane_uploads(cx)));
    assert_eq!(notice(&view, cx), None);
}

#[gpui::test]
fn a_failed_upload_is_a_visible_notice(cx: &mut TestAppContext) {
    let (open, _) = window(cx, true, Some(|| UploadError::Refused(500)));
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            png(),
        )))
    });
    cx.simulate_keystrokes("cmd-v");
    settle(cx);
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Couldn't paste: the machine refused the upload (HTTP 500)")
    );
}

#[gpui::test]
fn the_path_is_not_pasted_when_the_pane_changed(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    // Started directly, so the upload is still out while the pane changes.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.paste_image(Image::from_bytes(ImageFormat::Png, png()), cx);
            view.browser_state.selected_pane = Some("pane-b".into())
        })
    });
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Uploading to devbox…"),
        "the pane says what it waits for"
    );
    settle(cx);
    assert_eq!(sent.lock().unwrap().len(), 1);
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Not pasted: the pane changed before the upload finished")
    );
}

#[gpui::test]
fn a_second_paste_while_one_is_out_is_refused_aloud(cx: &mut TestAppContext) {
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.paste_image(Image::from_bytes(ImageFormat::Png, png()), cx);
            view.paste_image(Image::from_bytes(ImageFormat::Png, png()), cx);
        })
    });
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Still uploading the last paste; try again")
    );
    settle(cx);
    assert_eq!(sent.lock().unwrap().len(), 1, "one upload at a time");
    assert_eq!(inputs(&receiver).len(), 1);
}

#[gpui::test]
fn a_dropped_file_on_a_remote_pane_is_uploaded_and_pasted(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let file = dir.path().join("Notes.MD");
    std::fs::write(&file, b"# notes\n").unwrap();
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| view.update(cx, |view, cx| view.drop_files(&[file], None, cx)));
    settle(cx);
    assert_eq!(
        *sent.lock().unwrap(),
        vec![(b"# notes\n".to_vec(), Some("md".to_owned()))]
    );
    assert_eq!(
        inputs(&receiver),
        vec![r#"pane-a:Paste("/home/me/.tmux-ide/uploads/1.md ")"#.to_owned()]
    );
}

/// A drop the window gets from the platform, over the terminal.
#[gpui::test]
fn a_file_dropped_on_the_window_reaches_the_terminal(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let file = dir.path().join("log.txt");
    std::fs::write(&file, b"line\n").unwrap();
    let (open, sent) = window(cx, true, None);
    let Open { receiver, cx, .. } = open;
    let position = point(px(450.), px(350.));
    cx.simulate_event(gpui::FileDropEvent::Entered {
        position,
        paths: gpui::ExternalPaths(vec![file].into()),
    });
    cx.simulate_event(gpui::FileDropEvent::Submit { position });
    settle(cx);
    assert_eq!(
        *sent.lock().unwrap(),
        vec![(b"line\n".to_vec(), Some("txt".to_owned()))]
    );
    assert_eq!(
        inputs(&receiver),
        vec![r#"pane-a:Paste("/home/me/.tmux-ide/uploads/1.txt ")"#.to_owned()]
    );
}

#[gpui::test]
fn a_dropped_file_on_a_local_pane_is_pasted_by_its_own_path(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let file = dir.path().join("my shot.png");
    std::fs::write(&file, png()).unwrap();
    let (open, sent) = window(cx, false, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.drop_files(std::slice::from_ref(&file), None, cx)
        })
    });
    settle(cx);
    assert!(sent.lock().unwrap().is_empty(), "nothing to upload");
    let word = file.to_str().unwrap().replace(' ', "\\ ");
    assert_eq!(
        inputs(&receiver),
        vec![format!("pane-a:Paste({:?})", format!("{word} "))]
    );
}

#[gpui::test]
fn a_drop_on_another_pane_or_of_a_folder_is_refused(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let file = dir.path().join("a.txt");
    std::fs::write(&file, b"a").unwrap();
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    // pane-b starts at column 61; pane-a is selected.
    let on_b = cx.update(|_, cx| view.read(cx).test_cell_point(70.5, 1.5));
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.drop_files(std::slice::from_ref(&file), Some(on_b), cx)
        })
    });
    settle(cx);
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Click the pane first, then drop the file on it")
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.drop_files(&[dir.path().to_path_buf()], None, cx)
        })
    });
    settle(cx);
    let folder = dir
        .path()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert_eq!(
        notice(&view, cx),
        Some(format!(
            "Couldn't paste {folder}: only files can be dropped, not folders"
        ))
    );
    assert!(sent.lock().unwrap().is_empty());
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

#[test]
fn the_clipboard_image_is_taken_only_without_text() {
    let image = Image::from_bytes(ImageFormat::Png, png());
    assert!(clipboard_image(&ClipboardItem::new_image(&image)).is_some());
    assert!(clipboard_image(&ClipboardItem::new_string("x".into())).is_none());
    let empty = ClipboardItem::new_string(String::new());
    assert!(
        clipboard_image(&empty).is_none(),
        "no image, nothing to upload"
    );
    let caption = ClipboardEntry::String(gpui::ClipboardString::new("caption".into()));
    let picture = ClipboardEntry::Image(image);
    assert!(
        image_entry(&[caption, picture.clone()]).is_none(),
        "text beside an image pastes as text, as before"
    );
    let finder = ClipboardEntry::ExternalPaths(gpui::ExternalPaths(
        vec![PathBuf::from("/Users/me/shot.png")].into(),
    ));
    assert!(
        image_entry(&[finder, picture.clone()]).is_none(),
        "a Finder copy pastes its path, as before"
    );
    let blank = ClipboardEntry::String(gpui::ClipboardString::new(String::new()));
    assert!(image_entry(&[blank, picture]).is_some());
}

#[test]
fn image_bytes_pass_known_types_and_convert_the_rest() {
    let png = png();
    let same = image_bytes(&Image::from_bytes(ImageFormat::Png, png.clone())).unwrap();
    assert_eq!(same, (png, None));
    let svg = image_bytes(&Image::from_bytes(ImageFormat::Svg, b"<svg/>".to_vec())).unwrap();
    assert_eq!(svg, (b"<svg/>".to_vec(), Some("svg")));
    assert!(matches!(
        image_bytes(&Image::from_bytes(
            ImageFormat::Tiff,
            b"not a tiff".to_vec()
        )),
        Err(Failure::Unconvertible)
    ));
    assert!(matches!(
        image_bytes(&Image::from_bytes(ImageFormat::Ico, vec![0, 0, 1, 0])),
        Err(Failure::Unconvertible)
    ));
}

#[test]
fn paths_paste_as_shell_words_and_control_characters_are_refused() {
    assert_eq!(
        paste_text(&["/home/me/.tmux-ide/uploads/ab.png"]).unwrap(),
        "/home/me/.tmux-ide/uploads/ab.png "
    );
    assert_eq!(
        paste_text(&["/Users/a b/it's (1).png", "/x/y"]).unwrap(),
        "/Users/a\\ b/it\\'s\\ \\(1\\).png /x/y "
    );
    assert_eq!(paste_text(&["/tmp/ü.txt"]).unwrap(), "/tmp/ü.txt ");
    for bad in ["/tmp/a\nrm -rf ~", "/tmp/\u{1b}[2J", "/tmp/\u{9b}x", ""] {
        assert!(
            matches!(paste_text(&[bad]), Err(Failure::Unpastable)),
            "{bad:?}"
        );
    }
}

/// 16 files whose machine paths are just over 4 KiB each paste past the terminal's
/// 64 KiB paste limit: refused whole, never cut.
#[gpui::test]
fn a_paste_past_the_terminal_limit_is_refused_whole(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let files: Vec<PathBuf> = (0..16)
        .map(|n| {
            let file = dir.path().join(format!("{n}.txt"));
            std::fs::write(&file, b"x").unwrap();
            file
        })
        .collect();
    let (open, _) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    let long: UploadFn = Arc::new(|bytes: &[u8], _: Option<&str>| {
        Ok(uploaded(&format!("/{}.txt", "a".repeat(4092)), bytes))
    });
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.pane_uploads.fake = Some((long, true));
            view.drop_files(&files, None, cx);
        })
    });
    settle(cx);
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("Couldn't paste: the paths are longer than one paste may be")
    );
}

/// Every ASCII character a shell reads specially comes out escaped, so a
/// file named `$(cmd).png` is pasted as a name, never run (review item 1).
#[test]
fn every_shell_special_character_is_escaped() {
    for c in "$`;|&<>\\\"'!*?[]#~{}() ^".chars() {
        assert_eq!(
            paste_text(&[format!("/a{c}b")]).unwrap(),
            format!("/a\\{c}b "),
            "{c:?}"
        );
    }
    assert_eq!(
        paste_text(&["/tmp/$(touch x).png"]).unwrap(),
        "/tmp/\\$\\(touch\\ x\\).png "
    );
}

#[gpui::test]
fn a_drop_on_a_pane_not_taking_keys_is_refused(cx: &mut TestAppContext) {
    let dir = Scratch::new();
    let file = dir.path().join("a.txt");
    std::fs::write(&file, b"a").unwrap();
    let (open, sent) = window(cx, true, None);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.input_ready = false;
            view.drop_files(std::slice::from_ref(&file), None, cx);
        })
    });
    settle(cx);
    assert!(sent.lock().unwrap().is_empty(), "nothing uploaded");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(
        notice(&view, cx).as_deref(),
        Some("The pane isn't ready for input yet; drop the file again")
    );
}

#[test]
fn a_dropped_file_over_the_cap_is_refused_before_reading() {
    let dir = Scratch::new();
    let file = dir.path().join("big.bin");
    std::fs::File::create(&file)
        .unwrap()
        .set_len(MAX_UPLOAD_BYTES as u64 + 1)
        .unwrap();
    let (upload, sent) = fake(None);
    let result = run(Job::Files(vec![file]), &upload, true, "devbox");
    assert!(matches!(result, Err(Failure::TooLarge { name }) if name == "big.bin"));
    assert!(sent.lock().unwrap().is_empty());
}
