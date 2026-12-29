#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("native-appearance-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn config(&self) -> PathBuf {
        self.0.join("config.json")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[test]
fn every_generated_palette_is_valid_and_system_changes_do_not_write() {
    let mut owner = Owner::load(None).unwrap();
    assert!(owner.publication().valid());
    assert_eq!(owner.state.selected, "system");
    let dark = owner.state.theme.background;
    assert!(owner.system(System::Light));
    assert_ne!(owner.state.theme.background, dark);
    assert!(!owner.system(System::Light));
    for p in &owner.presets {
        assert_eq!(p.dark.palette.len(), 256);
        assert_eq!(&p.dark.palette[16..], &p.light.palette[16..]);
        if p.id != "system" {
            assert_eq!(p.dark.background, p.light.background);
        }
    }
}
#[test]
fn save_preserves_unrelated_fields_and_restores_in_a_new_owner() {
    let scratch = Scratch::new();
    let path = scratch.config();
    fs::write(
        &path,
        br#"{"theme":{"mode":"dark","automaticContrast":false},"unrelated":{"keep":42}}"#,
    )
    .unwrap();
    let mut owner = Owner::load(Some(path.clone())).unwrap();
    owner.select("nord");
    assert_eq!(owner.state.selected, "nord");
    assert!(owner.state.error.is_none());
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["theme"]["automaticContrast"], false);
    assert_eq!(raw["unrelated"]["keep"], 42);
    assert_eq!(
        Owner::load(Some(path.clone())).unwrap().state.selected,
        "nord"
    );
    owner.select("light");
    let before = fs::read(&path).unwrap();
    owner.system(System::Light);
    owner.system(System::Dark);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(Owner::load(Some(path)).unwrap().state.selected, "light");
    assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 1);
}
#[test]
fn failed_save_and_unknown_selection_retain_applied_theme_without_raw_errors() {
    let scratch = Scratch::new();
    let path = scratch.config();
    let mut owner = Owner::load(Some(path.clone())).unwrap();
    owner.select("dark");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    owner.select("nord");
    assert_eq!(owner.state.selected, "dark");
    assert_eq!(
        owner.state.error.as_deref(),
        Some("Could not save theme — try again")
    );
    owner.select("unknown");
    assert_eq!(owner.state.selected, "dark");
    assert_eq!(
        owner.state.error.as_deref(),
        Some("Unknown theme — choose an available theme")
    );
}
#[test]
fn malformed_or_oversized_config_is_not_destroyed_by_a_save() {
    let scratch = Scratch::new();
    let path = scratch.config();
    for bytes in [
        b"[1,2]".to_vec(),
        b"broken".to_vec(),
        vec![b' '; LIMIT as usize + 1],
    ] {
        fs::write(&path, &bytes).unwrap();
        let mut owner = Owner::load(Some(path.clone())).unwrap();
        owner.select("nord");
        assert_eq!(owner.state.selected, "system");
        assert!(owner.state.error.is_some());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}
#[test]
fn the_default_system_theme_is_neutral_in_light_and_neutral_dark_in_dark() {
    let mut owner = Owner::load(None).unwrap();
    assert_eq!(owner.publication().selected, "system");
    for (system, id) in [(System::Dark, "neutral-dark"), (System::Light, "neutral")] {
        owner.system(system);
        assert_eq!(shown(&owner), id);
    }
}
#[test]
fn linen_and_neutral_name_their_own_card_border() {
    let mut owner = Owner::load(None).unwrap();
    // An opaque line comes back from the flattening a rounding error off.
    let is = |line: gpui::Hsla, value: u32| {
        let (a, b) = (gpui::Rgba::from(line), gpui::rgb(value));
        [(a.r, b.r), (a.g, b.g), (a.b, b.b)]
            .iter()
            .all(|(a, b)| (a - b).abs() < 0.001)
    };
    let border = |owner: &Owner| {
        let theme = owner.publication().native();
        let palette = crate::tmux_snapshot::design::palette(&theme);
        crate::tmux_snapshot::pane_cards::render::Lines::of(&theme, &palette).rest
    };
    assert!(is(border(&owner), 0x2f2f30));
    owner.system(System::Light);
    assert!(is(border(&owner), 0xe4e4e3));
    owner.state.selected = "linen".into();
    owner.resolve();
    assert!(is(border(&owner), 0xe1dbcf));
    for preset in &owner.presets {
        let named = preset.id.starts_with("linen")
            || preset.id.starts_with("neutral")
            || preset.id == "system";
        for colors in [&preset.dark, &preset.light] {
            assert_eq!(colors.card_border.is_some(), named, "{}", preset.id);
            if !named {
                let mut theme = owner.publication().native();
                theme.card_border = colors.card_border;
                let palette = crate::tmux_snapshot::design::palette(&theme);
                assert_eq!(
                    crate::tmux_snapshot::pane_cards::render::Lines::of(&theme, &palette).rest,
                    bezel_theme::flatten(palette.border, palette.terminal_bg),
                    "{} keeps Bezel's border",
                    preset.id
                );
            }
        }
    }
}
/// The theme whose colours `owner` shows.
fn shown(owner: &Owner) -> &str {
    owner
        .presets
        .iter()
        .filter(|p| !["system", "dark", "light"].contains(&p.id.as_str()))
        .find(|p| {
            let (a, b) = (&p.dark, &owner.state.theme);
            (a.background, a.foreground, a.accent) == (b.background, b.foreground, b.accent)
        })
        .map(|p| p.id.as_str())
        .unwrap()
}
/// Settings files as 0.1.27 wrote them (its loader and writer are these; only
/// the themes were fewer). Whoever chose a theme keeps it, also as a side of
/// Match macOS; only who never chose moves to Neutral. Reading writes nothing.
#[test]
fn a_chosen_theme_stays_and_only_who_never_chose_moves_to_neutral() {
    let scratch = Scratch::new();
    let path = scratch.config();
    for (theme, light, dark) in [
        // Never chosen: no file is one, a file without a theme another.
        (json!(null), "neutral", "neutral-dark"),
        // Match macOS pressed, no side chosen.
        (
            json!({"mode": "system", "preset": ""}),
            "neutral",
            "neutral-dark",
        ),
        // Linen chosen outright: the same in light and dark.
        (
            json!({"mode": "light", "preset": "linen"}),
            "linen",
            "linen",
        ),
        (
            json!({"mode": "dark", "preset": "linen-dark"}),
            "linen-dark",
            "linen-dark",
        ),
        // Match macOS with Linen as both sides, as one, and other themes.
        (
            json!({"mode": "system", "preset": "", "light": "linen", "dark": "linen-dark"}),
            "linen",
            "linen-dark",
        ),
        (
            json!({"mode": "system", "preset": "", "light": "linen"}),
            "linen",
            "neutral-dark",
        ),
        (
            json!({"mode": "system", "preset": "", "dark": "linen-dark"}),
            "neutral",
            "linen-dark",
        ),
        (
            json!({"mode": "system", "preset": "", "light": "paper", "dark": "nord"}),
            "paper",
            "nord",
        ),
        // Sides chosen once, then another theme: the theme wins.
        (
            json!({"mode": "dark", "preset": "tokyo", "light": "linen"}),
            "tokyo",
            "tokyo",
        ),
    ] {
        let file = match &theme {
            Value::Null => json!({"unrelated": 1}),
            theme => json!({"theme": theme, "unrelated": 1}),
        };
        let bytes = serde_json::to_vec_pretty(&file).unwrap();
        fs::write(&path, &bytes).unwrap();
        let mut owner = Owner::load(Some(path.clone())).unwrap();
        for (system, want) in [(System::Light, light), (System::Dark, dark)] {
            owner.system(system);
            assert_eq!(shown(&owner), want, "{theme} in {system:?}");
        }
        assert_eq!(fs::read(&path).unwrap(), bytes, "{theme}: reading wrote");
    }
}
/// Neutral saves in the keys 0.1.27 reads. It doesn't know the name, so it
/// goes by the mode beside it, or by its own default for a side.
#[test]
fn an_older_app_still_reads_the_settings_file() {
    let scratch = Scratch::new();
    let path = scratch.config();
    let saved = || -> Value { serde_json::from_slice(&fs::read(&path).unwrap()).unwrap() };
    let mut owner = Owner::load(Some(path.clone())).unwrap();
    owner.select("neutral-dark");
    assert_eq!(
        saved()["theme"],
        json!({"mode": "dark", "preset": "neutral-dark"})
    );
    owner.select("neutral");
    assert_eq!(
        saved()["theme"],
        json!({"mode": "light", "preset": "neutral"})
    );
    owner.select_for(System::Dark, "neutral-dark");
    assert_eq!(
        saved()["theme"],
        json!({"mode": "system", "preset": "", "dark": "neutral-dark"})
    );
    let back = Owner::load(Some(path.clone())).unwrap();
    assert_eq!(back.state.selected, "system");
    assert_eq!(back.state.dark, "neutral-dark");
}
/// Needs input is the same amber in every theme (#1076): in Linen it is no
/// longer the accent, which was also its main button.
#[test]
fn linens_needs_input_pill_is_the_status_amber_on_its_wash() {
    use crate::tmux_snapshot::agent_indicator::{Plate, attention_pill_colors};
    let mut owner = Owner::load(None).unwrap();
    for (id, amber, alpha) in [("linen-dark", 0xf2b84b, 0.14), ("linen", 0x865600, 0.12)] {
        owner.state.selected = id.into();
        owner.resolve();
        let theme = owner.publication().native();
        for (on, plate) in [
            (Plate::Sidebar, theme.surface),
            (Plate::Header, theme.background),
        ] {
            let (wash, ink) = attention_pill_colors(&theme, on);
            // The amber, moved at most a few levels to clear 4.6:1.
            let near = |a: u32, b: u32| {
                [16, 8, 0]
                    .iter()
                    .all(|s| ((a >> s) & 0xff).abs_diff((b >> s) & 0xff) <= 6)
            };
            assert!(near(ink, amber), "#{ink:06x} vs #{amber:06x}");
            assert!(bezel_theme::contrast_ratio(gpui::rgb(ink).into(), wash) >= 4.5);
            let expected = bezel_theme::flatten(
                gpui::Hsla::from(gpui::rgb(amber)).opacity(alpha),
                gpui::rgb(plate).into(),
            );
            assert_eq!(wash, expected);
        }
    }
}
/// Match macOS switches between a chosen light theme and a chosen dark one
/// (owner, 18 Nov), saved as theme.light / theme.dark next to the TUI's keys.
#[test]
fn match_macos_follows_the_chosen_light_and_dark_themes() {
    let scratch = Scratch::new();
    let path = scratch.config();
    fs::write(
        &path,
        br#"{"theme":{"mode":"dark","preset":"tokyo"},"keep":1}"#,
    )
    .unwrap();
    let mut owner = Owner::load(Some(path.clone())).unwrap();
    // Unset, the pair is Neutral.
    assert_eq!(
        (owner.state.light.as_str(), owner.state.dark.as_str()),
        ("neutral", "neutral-dark")
    );
    let colors = |id: &str, side: System| {
        let p = catalog().iter().find(|p| p.id == id).unwrap();
        match side {
            System::Light => p.light.background,
            System::Dark => p.dark.background,
        }
    };
    owner.select_for(System::Dark, "nord");
    owner.select_for(System::Light, "paper");
    assert!(owner.state.error.is_none());
    assert_eq!(
        owner.state.selected, "system",
        "choosing a side is Match macOS"
    );
    assert_eq!(owner.state.theme.background, colors("nord", System::Dark));
    owner.system(System::Light);
    assert_eq!(owner.state.theme.background, colors("paper", System::Light));
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["theme"]["mode"], "system");
    assert_eq!(raw["theme"]["preset"], "");
    assert_eq!(raw["theme"]["light"], "paper");
    assert_eq!(raw["theme"]["dark"], "nord");
    assert_eq!(raw["keep"], 1);
    // A new owner reads the pair back, and picking one theme keeps it.
    let mut back = Owner::load(Some(path.clone())).unwrap();
    assert_eq!(
        (back.state.light.as_str(), back.state.dark.as_str()),
        ("paper", "nord")
    );
    back.select("gruvbox");
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["theme"]["light"], "paper");
    assert_eq!(raw["theme"]["preset"], "gruvbox");
    // A side takes only a theme of its own kind, and nothing is written.
    let before = fs::read(&path).unwrap();
    back.select_for(System::Light, "nord");
    assert!(back.state.error.is_some());
    assert_eq!(back.state.selected, "gruvbox");
    assert_eq!(fs::read(&path).unwrap(), before);
}
#[test]
fn a_pair_naming_an_unknown_or_wrong_kind_theme_falls_back_to_neutral() {
    let scratch = Scratch::new();
    let path = scratch.config();
    for (light, dark) in [("nord", "paper"), ("nope", "also-nope"), ("system", "dark")] {
        fs::write(
            &path,
            serde_json::to_vec(&json!({"theme": {"mode": "system", "light": light, "dark": dark}}))
                .unwrap(),
        )
        .unwrap();
        let owner = Owner::load(Some(path.clone())).unwrap();
        assert_eq!(owner.state.light, "neutral", "{light}");
        let dark_ok = dark == "dark";
        assert_eq!(
            owner.state.dark,
            if dark_ok { "dark" } else { "neutral-dark" },
            "{dark}"
        );
        assert!(owner.publication().valid());
    }
}
