/**
 * Shared tmux pane-chrome contract.
 *
 * This is deliberately engine-neutral: launch and `adopt` reserve the row and
 * the updater fills the chip option. The apps draw their own pane headers and
 * need no row. Keeping the wire-format constants here prevents either
 * presentation adapter from becoming the other's dependency.
 */

/** Per-pane chip rendered by native tmux in the row. */
export const PANE_CHROME_CHIP_OPTION = "@tmux_ide_chip";

/** The pane title row: the agent chip, else the pane's title. */
export const PANE_CHROME_BORDER_FORMAT = ` #{?#{${PANE_CHROME_CHIP_OPTION}},#{${PANE_CHROME_CHIP_OPTION}},#{pane_title}} `;
