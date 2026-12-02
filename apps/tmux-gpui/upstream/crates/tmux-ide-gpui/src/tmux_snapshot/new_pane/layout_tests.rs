//! The picker in narrow panes (#929): the box fits the pane with at least
//! 12 px each side, is centred, and nothing in it runs past the pane. Text
//! shortens instead, the machine part of the where line first.
use super::*;
use crate::tmux_snapshot::new_pane::picker::{EDGE, Seed};

/// The pane, as wide as the panel body the picker fills.
struct Pane {
    picker: Entity<Picker>,
}
impl Render for Pane {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(self.picker.clone())
    }
}

#[derive(Clone, Copy, Debug)]
enum Shown {
    List,
    Typed,
    Agent,
}

const PLACE: &str = "Right of Session feedback confirmation";

fn state(shown: Shown, place: &str) -> browser::State {
    let mut state = browser::State {
        surface: browser::Surface::Workspace,
        chat_workspace: Some("fixture".into()),
        selected_session: Some("s".into()),
        sessions: vec![browser::Choice {
            id: "s".into(),
            label: "a-session-with-a-rather-long-project-name".into(),
            pane_count: None,
            window_id: None,
            browser_icon: None,
            display_name_source: None,
            window_label: None,
            largest_window: None,
        }],
        ..Default::default()
    };
    state.remote_copy.machine = "Local".into();
    state.new_panes.insert(
        "pane-b".into(),
        Seed {
            text: match shown {
                Shown::Typed => "pnpm --filter @tmux-ide/daemon run dev -- --watch".into(),
                _ => String::new(),
            },
            agent: matches!(shown, Shown::Agent),
            place: place.into(),
        },
    );
    state
}

/// The selectors of the picker's parts in `shown`.
fn parts(shown: Shown) -> Vec<&'static str> {
    let mut parts: Vec<&'static str> = match shown {
        Shown::List | Shown::Typed => vec![
            "new-pane-query",
            "new-pane-where",
            "new-pane-place",
            "new-pane-machine",
            "new-pane-footer",
            "new-pane-row:0",
            "new-pane-row-name:0",
            "new-pane-row-detail",
        ],
        Shown::Agent => vec![
            "new-pane-back-title",
            "new-pane-agent-title",
            "new-pane-agent:claude-code",
            "new-pane-agent-name",
            "new-pane-agent-note",
            "new-pane-field",
            "new-pane-back",
            "new-pane-start-chat",
        ],
    };
    parts.push("new-pane-picker");
    parts
}

fn layout(
    cx: &mut TestAppContext,
    width: f32,
    shown: Shown,
) -> (VisualTestContext, Entity<Picker>) {
    layout_at(cx, width, shown, PLACE)
}

fn layout_at(
    cx: &mut TestAppContext,
    width: f32,
    shown: Shown,
    place: &str,
) -> (VisualTestContext, Entity<Picker>) {
    let place = place.to_owned();
    let (pane, vcx) = cx.add_window_view(|_, cx| {
        let picker = cx.new(|_| Picker::new("pane-b".into(), WeakEntity::new_invalid()));
        picker.update(cx, |picker, _| {
            picker.sync(&state(shown, &place), &Theme::default())
        });
        Pane { picker }
    });
    let picker = pane.read_with(vcx, |pane, _| pane.picker.clone());
    let mut vcx = vcx.clone();
    vcx.simulate_resize(size(px(width), px(700.)));
    vcx.update(|window, cx| window.draw(cx).clear(cx));
    (vcx, picker)
}

#[gpui::test]
fn the_picker_fits_and_centres_in_narrow_panes(cx: &mut TestAppContext) {
    // The owner's sizes, and one narrower still, where the buttons wrap.
    for width in [240., 320., 400., 500., 800.] {
        for shown in [Shown::List, Shown::Typed, Shown::Agent] {
            let (mut vcx, _) = layout(cx, width, shown);
            let card = vcx.debug_bounds("new-pane-picker").unwrap();
            let left = f32::from(card.left());
            let right = width - f32::from(card.right());
            assert!(
                left >= EDGE - 0.5 && right >= EDGE - 0.5,
                "{width} {shown:?}: {left} | {right} from the edges"
            );
            assert!(
                (left - right).abs() <= 1.,
                "{width} {shown:?}: centred, {left} | {right}"
            );
            for part in parts(shown) {
                let bounds = vcx
                    .debug_bounds(part)
                    .unwrap_or_else(|| panic!("{width} {shown:?}: {part} is drawn"));
                assert!(
                    bounds.left() >= card.left() && bounds.right() <= card.right(),
                    "{width} {shown:?}: {part} {bounds:?} inside the box {card:?}"
                );
            }
        }
    }
}

/// Where the room runs out, the machine gives way before the pane's name.
#[gpui::test]
fn the_machine_shortens_before_the_place(cx: &mut TestAppContext) {
    let (mut wide, _) = layout_at(cx, 800., Shown::List, "Right of cargo test");
    let place = wide.debug_bounds("new-pane-place").unwrap().size.width;
    let machine = wide.debug_bounds("new-pane-machine").unwrap().size.width;
    let (mut narrow, _) = layout_at(cx, 320., Shown::List, "Right of cargo test");
    let narrow_place = narrow.debug_bounds("new-pane-place").unwrap().size.width;
    let narrow_machine = narrow.debug_bounds("new-pane-machine").unwrap().size.width;
    assert!(
        machine > px(10.),
        "with room the machine shows: {machine:?}"
    );
    // Long typed text takes the room the where line leaves, not its room.
    let (mut typed, _) = layout_at(cx, 800., Shown::Typed, "Right of cargo test");
    let typed_place = typed.debug_bounds("new-pane-place").unwrap().size.width;
    assert!(
        typed_place >= place - px(0.5),
        "{typed_place:?} of {place:?}"
    );
    assert!(narrow_machine < machine, "the machine shortens");
    assert!(
        narrow_machine < px(1.) || narrow_place >= place - px(0.5),
        "the place keeps its width while the machine still has some: {narrow_place:?} of {place:?}, machine {narrow_machine:?}"
    );
}
