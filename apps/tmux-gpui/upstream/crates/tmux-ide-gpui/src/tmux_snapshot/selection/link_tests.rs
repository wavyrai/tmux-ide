//! A Shift press records a link on its selection; leaving the press cell
//! drops it (#889). A pointer left of or above the pane is outside every cell,
//! though its coordinate floors to column or row 0.
use super::*;

const URL: &str = "https://example.invalid/";

fn linked(x: f32, y: f32) -> anyhow::Result<Capture> {
    let state = state()?;
    Capture::begin(&state, x, y)
        .map(|selection| selection.with_link(Some(URL.into()), x, y))
        .ok_or_else(|| anyhow::anyhow!("selection"))
}

#[test]
fn the_link_survives_moves_inside_its_press_cell() -> anyhow::Result<()> {
    let mut selection = linked(0.2, 0.2)?;
    selection.update(0.9, 0.9)?;
    assert_eq!(selection.take_link().as_deref(), Some(URL));
    assert!(selection.take_link().is_none(), "taken once");
    Ok(())
}

#[test]
fn a_pointer_left_of_column_0_drops_the_link() -> anyhow::Result<()> {
    let mut selection = linked(0.5, 0.5)?;
    selection.update(-0.5, 0.5)?;
    assert!(selection.take_link().is_none());
    Ok(())
}

#[test]
fn a_pointer_above_row_0_drops_the_link() -> anyhow::Result<()> {
    let mut selection = linked(0.5, 0.5)?;
    selection.update(0.5, -0.5)?;
    assert!(selection.take_link().is_none());
    Ok(())
}
