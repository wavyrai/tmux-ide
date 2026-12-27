//! The app's corners and text styles, as Bezel's own elements take them.
use super::Bridged;
use bezel_theme::{AppExt as _, Brand};
use gpui::App;

/// The base every Bezel corner is a multiple of: 1.5 for a menu or a card,
/// whose items then get 16 less its 4 of padding (#1028).
const BASE_RADIUS: f32 = crate::lattice::size::CARD_RADIUS / 1.5;

/// Gives Bezel the app's corners, and its documents the app's text styles.
/// It keeps the corners with its brand, for the whole
/// process, so this acts once: before the first window opens.
pub(super) fn prepare(cx: &mut App) {
    let brand = cx.brand();
    if brand.radius != BASE_RADIUS {
        crate::typography::install(cx);
        // It installs a palette too; the caller has to put its own back.
        cx.set_brand(Brand {
            radius: BASE_RADIUS,
            ..brand
        });
        if cx.has_global::<Bridged>() {
            cx.remove_global::<Bridged>();
        }
    }
}
