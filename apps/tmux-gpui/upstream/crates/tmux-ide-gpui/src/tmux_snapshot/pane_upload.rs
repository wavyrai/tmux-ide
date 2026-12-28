//! Paste a screenshot or drop a file onto a terminal pane (#900). Cmd-V with
//! an image on the Mac clipboard, or a file dropped on the pane, puts the
//! bytes on the pane's machine through its daemon (`POST /api/v2/uploads`)
//! and pastes the path the daemon names, so a CLI agent there can open it.
//!
//! A file dropped on a pane of this Mac is pasted by its own path: it is
//! already here. Text paste is unchanged. Every failure says so in the pane;
//! nothing is dropped silently.
use super::{SnapshotView, browser::NativeOwner, keys};
use crate::typography::{self, Typeset as _};
use gpui::{
    AnyElement, ClipboardEntry, ClipboardItem, Context, Image, ImageFormat, Pixels, Point, div,
    prelude::*, px,
};
use herdr_client::tmux_daemon::{MAX_UPLOAD_BYTES, UploadError, Uploaded};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

/// How long a finished upload's notice stays over the pane.
const NOTICE_FOR: Duration = Duration::from_secs(6);
/// Files one drop takes.
const MAX_DROPPED_FILES: usize = 16;

/// Sends bytes (and the extension of a file that isn't an image) to the
/// machine's daemon. The app's is `herdr_client::tmux_daemon::upload_bytes`
/// on the window's source; tests use a fake.
pub(super) type UploadFn =
    Arc<dyn Fn(&[u8], Option<&str>) -> Result<Uploaded, UploadError> + Send + Sync>;

/// What a paste or drop puts on the machine.
pub(super) enum Job {
    Image(Image),
    Files(Vec<PathBuf>),
}

/// Why nothing was pasted, in the words the pane shows.
#[derive(Debug, thiserror::Error)]
pub(super) enum Failure {
    #[error("Update the daemon on {0} to paste images and files")]
    Unsupported(String),
    #[error("Couldn't paste: this image type can't be converted to PNG")]
    Unconvertible,
    #[error("Couldn't paste {name}: it is larger than 32 MB")]
    TooLarge { name: String },
    #[error("Couldn't paste {name}: it is empty")]
    Empty { name: String },
    #[error("Couldn't paste {name}: only files can be dropped, not folders")]
    NotAFile { name: String },
    #[error("Couldn't read {name}")]
    Read {
        name: String,
        #[source]
        source: std::io::Error,
    },
    #[error("Couldn't paste: the path has characters a terminal can't take")]
    Unpastable,
    #[error("Couldn't paste: the paths are longer than one paste may be")]
    PasteTooLong,
    #[error("Couldn't paste: {0}")]
    Upload(#[source] UploadError),
}

/// The pane a paste or drop goes to, fixed when it starts: the answer is
/// pasted only if that pane is still the one taking keys.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Target {
    request: u64,
    pane: Option<String>,
}

#[derive(Default)]
pub(super) struct PaneUploads {
    owner: Option<NativeOwner>,
    #[cfg(test)]
    pub(super) fake: Option<(UploadFn, bool)>,
    busy: bool,
    /// What the pane shows, and until when; `None` while an upload runs.
    notice: Option<(String, Option<Instant>)>,
}

impl PaneUploads {
    pub(super) fn new(owner: Option<NativeOwner>) -> Self {
        Self {
            owner,
            ..Self::default()
        }
    }

    /// The upload for the window's machine, and whether that machine is
    /// remote. `None` before the window has a machine.
    fn uploader(&self) -> Option<(UploadFn, bool)> {
        #[cfg(test)]
        if let Some(fake) = &self.fake {
            return Some(fake.clone());
        }
        let source = self.owner.as_ref()?.observation_source().ok()?;
        let remote = source.ssh_target().is_some();
        let upload: UploadFn = Arc::new(move |bytes: &[u8], extension: Option<&str>| {
            herdr_client::tmux_daemon::upload_bytes(&source, bytes, extension)
        });
        Some((upload, remote))
    }

    pub(super) fn notice(&self, now: Instant) -> Option<&str> {
        (self.notice.as_ref())
            .filter(|(_, until)| until.is_none_or(|until| now < until))
            .map(|(text, _)| text.as_str())
    }

    fn say(&mut self, text: String, now: Instant) {
        self.notice = Some((text, Some(now + NOTICE_FOR)));
    }

    /// Clears a notice whose time is up. True when the pane must redraw.
    pub(super) fn sync(&mut self, now: Instant) -> bool {
        let expired = (self.notice.as_ref())
            .is_some_and(|(_, until)| until.is_some_and(|until| now >= until));
        if expired {
            self.notice = None;
        }
        expired
    }

    pub(super) fn due_at(&self) -> Option<Instant> {
        self.notice.as_ref().and_then(|(_, until)| *until)
    }
}

/// The image on the clipboard, when it holds one and no text: text pastes
/// as it always has.
pub(super) fn clipboard_image(item: &ClipboardItem) -> Option<Image> {
    image_entry(item.entries())
}

/// [`clipboard_image`] over the entries. A file copied in Finder counts as
/// text, as `ClipboardItem::text` reads it: its Mac path pastes as before.
fn image_entry(entries: &[ClipboardEntry]) -> Option<Image> {
    let text = entries.iter().any(|entry| match entry {
        ClipboardEntry::String(string) => !string.text.is_empty(),
        ClipboardEntry::ExternalPaths(paths) => !paths.paths().is_empty(),
        ClipboardEntry::Image(_) => false,
    });
    if text {
        return None;
    }
    entries.iter().find_map(|entry| match entry {
        ClipboardEntry::Image(image) => Some(image.clone()),
        _ => None,
    })
}

/// The bytes to upload for a clipboard image, and the extension to send with
/// them. PNG, JPEG, GIF and WebP go as they are (the daemon sniffs those);
/// the Mac's TIFF and a BMP become PNG, which an agent can read.
pub(super) fn image_bytes(image: &Image) -> Result<(Vec<u8>, Option<&'static str>), Failure> {
    let convert = |format| {
        let decoded = image::load_from_memory_with_format(&image.bytes, format)
            .map_err(|_| Failure::Unconvertible)?;
        let mut png = std::io::Cursor::new(Vec::new());
        decoded
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|_| Failure::Unconvertible)?;
        Ok((png.into_inner(), None))
    };
    match image.format {
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::Webp => {
            Ok((image.bytes.clone(), None))
        }
        ImageFormat::Tiff => convert(image::ImageFormat::Tiff),
        ImageFormat::Bmp => convert(image::ImageFormat::Bmp),
        ImageFormat::Svg => Ok((image.bytes.clone(), Some("svg"))),
        ImageFormat::Ico | ImageFormat::Pnm => Err(Failure::Unconvertible),
    }
}

/// The lowercased extension of a dropped file, when the daemon can take it.
fn extension(path: &Path) -> Option<String> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    ((1..=16).contains(&extension.len())
        && extension
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
    .then_some(extension)
}

fn name(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.display().to_string(),
        |n| n.to_string_lossy().into(),
    )
}

/// A path as a shell reads it: ASCII punctuation a shell treats specially is
/// escaped with a backslash, like Terminal does for a drop. A path with a
/// control character is refused: pasted, a newline would run a command.
fn shell_word(path: &str) -> Result<String, Failure> {
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err(Failure::Unpastable);
    }
    let mut word = String::with_capacity(path.len());
    for c in path.chars() {
        if c.is_ascii() && !c.is_ascii_alphanumeric() && !"/._-+,:@%=".contains(c) {
            word.push('\\');
        }
        word.push(c);
    }
    Ok(word)
}

/// The text to paste for `paths`: one word each, a space after each, as a
/// drop in Terminal pastes them.
pub(super) fn paste_text<S: AsRef<str>>(paths: &[S]) -> Result<String, Failure> {
    let mut text = String::new();
    for path in paths {
        text.push_str(&shell_word(path.as_ref())?);
        text.push(' ');
    }
    Ok(text)
}

/// Runs off the UI thread: converts or reads, uploads, and returns the paths
/// to paste. A file dropped on a pane of this Mac is not uploaded.
pub(super) fn run(
    job: Job,
    upload: &UploadFn,
    remote: bool,
    machine: &str,
) -> Result<Vec<String>, Failure> {
    let send = |bytes: &[u8], extension: Option<&str>, name: &str| {
        upload(bytes, extension)
            .map(|uploaded| uploaded.path)
            .map_err(|error| match error {
                UploadError::Unsupported => Failure::Unsupported(machine.to_owned()),
                UploadError::TooLarge { .. } => Failure::TooLarge { name: name.into() },
                UploadError::Empty => Failure::Empty { name: name.into() },
                other => Failure::Upload(other),
            })
    };
    match job {
        Job::Image(image) => {
            let (bytes, extension) = image_bytes(&image)?;
            Ok(vec![send(&bytes, extension, "the image")?])
        }
        Job::Files(paths) => {
            let mut pasted = Vec::with_capacity(paths.len());
            for path in paths {
                let name = name(&path);
                let meta = std::fs::metadata(&path).map_err(|source| Failure::Read {
                    name: name.clone(),
                    source,
                })?;
                if !meta.is_file() {
                    return Err(Failure::NotAFile { name });
                }
                if !remote {
                    // A name that isn't UTF-8 can't be pasted as the same path.
                    pasted.push(path.to_str().ok_or(Failure::Unpastable)?.to_owned());
                    continue;
                }
                if meta.len() > MAX_UPLOAD_BYTES as u64 {
                    return Err(Failure::TooLarge { name });
                }
                let bytes = std::fs::read(&path).map_err(|source| Failure::Read {
                    name: name.clone(),
                    source,
                })?;
                pasted.push(send(&bytes, extension(&path).as_deref(), &name)?);
            }
            Ok(pasted)
        }
    }
}

impl SnapshotView {
    fn upload_target(&self) -> Target {
        Target {
            request: self.browser_request,
            pane: self.browser_state.selected_pane.clone(),
        }
    }

    fn upload_machine(&self, remote: bool) -> String {
        match self.browser_state.remote_copy.machine.trim() {
            _ if !remote => "this Mac".to_owned(),
            "" => "the machine".to_owned(),
            name => name.to_owned(),
        }
    }

    /// Cmd-V with an image and no text on the clipboard.
    pub(super) fn paste_image(&mut self, image: Image, cx: &mut Context<Self>) {
        self.start_upload(Job::Image(image), cx);
    }

    /// Files dropped on the terminal at `position`. They go to the selected
    /// pane; a drop on another pane is refused, since keys go to the
    /// selected one.
    pub(super) fn drop_files(
        &mut self,
        paths: &[PathBuf],
        position: Option<Point<Pixels>>,
        cx: &mut Context<Self>,
    ) {
        let now = cx.background_executor().now();
        if paths.is_empty() {
            return;
        }
        // The same gate as typing and Cmd-V: no upload for a pane not taking keys.
        if !self.browser_state.input_ready && !self.pending_input_ready() {
            self.pane_uploads.say(
                "The pane isn't ready for input yet; drop the file again".into(),
                now,
            );
            cx.notify();
            return;
        }
        if position.is_some_and(|at| {
            let hit = self.pane_at(at);
            hit.is_some() && hit.as_deref() != self.browser_state.selected_pane.as_deref()
        }) {
            self.pane_uploads
                .say("Click the pane first, then drop the file on it".into(), now);
            cx.notify();
            return;
        }
        if paths.len() > MAX_DROPPED_FILES {
            self.pane_uploads.say(
                format!("Couldn't paste: drop at most {MAX_DROPPED_FILES} files at once"),
                now,
            );
            cx.notify();
            return;
        }
        self.start_upload(Job::Files(paths.to_vec()), cx);
    }

    fn start_upload(&mut self, job: Job, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        if self.pane_uploads.busy {
            self.pane_uploads
                .say("Still uploading the last paste; try again".into(), now);
            cx.notify();
            return;
        }
        let Some((upload, remote)) = self.pane_uploads.uploader() else {
            self.pane_uploads
                .say("Couldn't paste: this window has no machine yet".into(), now);
            cx.notify();
            return;
        };
        let machine = self.upload_machine(remote);
        let target = self.upload_target();
        let uploads = matches!(job, Job::Image(_)) || remote;
        if uploads {
            self.pane_uploads.notice = Some((format!("Uploading to {machine}…"), None));
        }
        self.pane_uploads.busy = true;
        let task = cx
            .background_executor()
            .spawn(async move { run(job, &upload, remote, &machine) });
        cx.spawn(async move |view, cx| {
            let result = task.await;
            let _ = view.update(cx, |view, cx| view.finish_upload(target, result, cx));
        })
        .detach();
        cx.notify();
    }

    fn finish_upload(
        &mut self,
        target: Target,
        result: Result<Vec<String>, Failure>,
        cx: &mut Context<Self>,
    ) {
        let now = cx.background_executor().now();
        self.pane_uploads.busy = false;
        self.pane_uploads.notice = None;
        let text = result.and_then(|paths| paste_text(&paths));
        let input = match text {
            Ok(text) => keys::clipboard_text(text).ok_or(Failure::PasteTooLong),
            Err(failure) => Err(failure),
        };
        match input {
            Ok(_) if self.upload_target() != target => self.pane_uploads.say(
                "Not pasted: the pane changed before the upload finished".into(),
                now,
            ),
            Ok(input) => self.queue_input(input, cx),
            Err(failure) => self.pane_uploads.say(failure.to_string(), now),
        }
        cx.notify();
    }

    /// The pane under `position` in the terminal, as a click finds it.
    fn pane_at(&self, position: Point<Pixels>) -> Option<String> {
        let width = self.input_cell_width?;
        let point = self.terminal_point(position)?;
        super::hit_regions::hit(
            &self.browser_state.regions,
            f32::from(point.x),
            f32::from(point.y),
            width,
            self.terminal_height(),
        )
        .map(str::to_owned)
    }

    /// The upload's notice over the selected pane, on the same glass as the
    /// "keys not sent" toast, which wins when both have something to say.
    pub(super) fn upload_toast(&self, width: f32, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.pane_notice().is_some() {
            return None;
        }
        let words = self
            .pane_uploads
            .notice(cx.background_executor().now())?
            .to_owned();
        use bezel_ui::surface::Surfaced as _;
        let bezel = bezel_theme::Theme::of(cx).clone();
        let ink = super::connection::toast_ink(&bezel);
        Some(
            self.toast_area(width)
                .flex()
                .items_end()
                .justify_center()
                .pb(px(crate::lattice::MARGIN))
                .child(
                    div()
                        .debug_selector(|| "tmux-upload-notice".into())
                        .mx(px(crate::lattice::BLOCK))
                        .px(px(crate::lattice::INSET))
                        .py(px(crate::lattice::GAP))
                        .rounded_full()
                        .text_color(ink)
                        .typeset(typography::SMALL)
                        .children(super::design::ink_probe(|| "upload-notice".into()))
                        .child(words)
                        .surface(
                            &bezel,
                            bezel_theme::SurfaceStyle::Glass(bezel_theme::Glass::Regular),
                        ),
                )
                .into_any_element(),
        )
    }

    /// Runs on the UI task: clears a notice whose time is up.
    pub(super) fn tick_pane_uploads(&mut self, cx: &mut Context<Self>) {
        if self.pane_uploads.sync(cx.background_executor().now()) {
            cx.notify();
        }
    }
}

#[cfg(test)]
#[path = "pane_upload_tests.rs"]
mod tests;
