// #1000 follow-up: what the capture that reads a pane's whole history, after a
// skip, does with the output and the images in front of it.
import { afterEach, expect, it, vi } from "vitest";
import {
  MB,
  ROWS,
  cutOf,
  deepCut,
  flood,
  lineText,
  open,
  skipCut,
} from "./__tests__/catchup-pane.ts";
import { BACKLOG_SKIP_INTERVAL_MS } from "./output-backlog.ts";
import { XtermTerminalInterpreterBackend } from "./xterm-terminal-interpreter-backend.ts";

afterEach(() => void vi.restoreAllMocks());

const IMAGE = "\x1b_Ga=T,q=2,f=24,s=1,v=1,i=1,c=2,r=1;AAEC\x1b\\";

/** A pane that skipped, drew an image, and has asked for its whole history. */
async function askedWithImage() {
  const pane = await open();
  let rows: readonly number[] = [];
  pane.owner.subscribeGraphics((state) => void (rows = state.placements.map(({ row }) => row)));
  pane.output(flood(9 * MB));
  pane.answer(skipCut("cut"));
  await pane.shows("cut");
  pane.output(`${IMAGE} img`);
  await pane.shows("img");
  expect(rows).toEqual([ROWS - 1]);
  pane.owner.wantHistory();
  await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenLastCalledWith(10_000));
  return { pane, placed: () => rows };
}

it.each([
  ["drawn", 0.5],
  ["too much to draw", 3],
])(
  "shows no image where one was, when the output that scrolled it away is %s",
  async (_, size) => {
    const { pane, placed } = await askedWithImage();
    pane.output(flood(size * MB));
    pane.answer(deepCut("later"));
    const state = await pane.shows("later");
    expect(state.grid.map(lineText).join()).not.toContain("img");
    expect(placed()).toEqual([]);
    // Nor when the next output is drawn.
    pane.output(" on");
    await pane.shows("later on");
    expect(placed()).toEqual([]);
    await pane.owner.dispose();
  },
  60_000,
);

it("fetches the history with a pause when it cannot be read without one", async () => {
  const { pane } = await askedWithImage();
  // One that is only refused is asked for again.
  const asked = pane.requestStreamCut.mock.calls.length;
  pane.answer(null);
  await vi.waitFor(() => expect(pane.requestStreamCut.mock.calls.length).toBeGreaterThan(asked));
  expect(pane.reseed).not.toHaveBeenCalled();
  pane.unavailable();
  expect(pane.reseed).toHaveBeenCalledExactlyOnceWith("history-gap");
  await pane.owner.dispose();
}, 60_000);

it("does not pause a pane whose skip is unavailable", async () => {
  const pane = await open();
  pane.output(flood(9 * MB));
  await vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenCalled());
  pane.unavailable();
  expect(pane.reseed).not.toHaveBeenCalled();
  await pane.owner.dispose();
}, 60_000);

it("does not draw a large queue in front of a capture that holds it", async () => {
  const { pane } = await askedWithImage();
  const written = vi.spyOn(XtermTerminalInterpreterBackend.prototype, "write");
  pane.output(flood(3 * MB));
  pane.answer(cutOf("later"));
  await pane.shows("later");
  const bytes = written.mock.calls.reduce((sum, [data]) => sum + data.length, 0);
  expect(bytes).toBeLessThan(MB);
  await pane.owner.dispose();
}, 60_000);

it("drops an image behind a full-screen program when the history arrives", async () => {
  const { pane, placed } = await askedWithImage();
  pane.output("\x1b[?1049h\x1b[Heditor");
  await pane.shows("editor");
  // Two more rows of history than the pane had, so the image's row is not known.
  const { cursor, ...held } = skipCut("shell");
  const seed = Buffer.concat([Buffer.from("older\r\nold\r\n"), held.seed.data]);
  const cut = { ...held, cursor, seed: { type: "seed" as const, data: seed } };
  pane.answer({ ...cut, cursor: { ...cursor, observedModes: { alternateScreen: true } } });
  await pane.shows("shell");
  // The program ends: the pane is captured once more, now with the same rows.
  pane.requestStreamCut.mockReturnValue(false);
  pane.output("\x1b[?1049l");
  await vi.waitFor(() => expect(pane.reseed).toHaveBeenCalled());
  pane.seed(cut);
  await vi.waitFor(async () => expect((await pane.read()).modes.alternateScreen).toBe(false));
  expect(placed()).toEqual([]);
  await pane.owner.dispose();
}, 60_000);

it("asks for the whole history again after a new capture of the pane", async () => {
  const pane = await open();
  const asked = (rows: number) =>
    vi.waitFor(() => expect(pane.requestStreamCut).toHaveBeenLastCalledWith(rows), {
      timeout: 5_000,
    });
  pane.output(flood(9 * MB));
  pane.answer(skipCut("first"));
  await asked(10_000);
  pane.tooLarge();
  await asked(5_000);
  pane.tooLarge();
  // Cleared, or narrower now: all of tmux's rows may fit.
  pane.seed(cutOf("captured"));
  await pane.shows("captured");
  await new Promise((resolve) => setTimeout(resolve, BACKLOG_SKIP_INTERVAL_MS + 50));
  pane.output(flood(9 * MB));
  await asked(256);
  pane.answer(skipCut("second"));
  await asked(10_000);
  await pane.owner.dispose();
}, 60_000);
