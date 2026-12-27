import { describe, expect, it } from "vitest";
import {
  TMUX_SETTING_BATCH_BYTES,
  tmuxSettingBatches,
  type TmuxSetting,
} from "./tmux-setting-batches.ts";
import { quotedTmuxWord, tmuxWord } from "./tmux-word.ts";

const pane = (target: string, value: string, option = "@a"): TmuxSetting => ({
  scope: "pane",
  target,
  option,
  value,
});
/** What the two guards around a batch make of its script. */
const wire = (command: readonly string[]) =>
  Buffer.byteLength(quotedTmuxWord(quotedTmuxWord(command[3]!)), "utf8");

describe("tmuxSettingBatches", () => {
  it("writes one script in order, with the read last", () => {
    expect(
      tmuxSettingBatches(
        [
          [pane("%1", "x"), pane("%1", "two words", "@b")],
          [],
          [{ scope: "window", target: "@2", option: "@w", value: "y" }],
          [{ scope: "session", target: "$3", option: "@s", value: ";" }],
        ],
        ["list-panes", "-t", "$3"],
      ),
    ).toEqual([
      [
        "if-shell",
        "-F",
        "1",
        "set-option -p -t %1 @a x ; set-option -p -t %1 @b 'two words' ; " +
          "set-option -w -t @2 @w y ; set-option -t '$3' @s ';' ; list-panes -t '$3'",
      ],
    ]);
  });

  it("has nothing to run without settings, and only the read when there is one", () => {
    expect(tmuxSettingBatches([[]])).toEqual([]);
    expect(tmuxSettingBatches([], ["list-panes"])).toEqual([["if-shell", "-F", "1", "list-panes"]]);
  });

  it.each([
    ["short plain values", "v"],
    ["long values", "v".repeat(900)],
    ["quotes, which every guard makes longer", "it's '".repeat(20)],
    ["multi-byte text", "é漢🙂".repeat(60)],
  ])("splits by bytes on the wire: %s", (_what, value) => {
    const groups = Array.from({ length: 400 }, (_, i) => [
      pane(`%${i}`, value),
      pane(`%${i}`, value, "@b"),
    ]);
    const batches = tmuxSettingBatches(groups);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(wire(batch)).toBeLessThanOrEqual(TMUX_SETTING_BATCH_BYTES);
    // No batch could have taken the next one's first group, and no group parts.
    const scripts = batches.map((batch) => batch[3]!);
    expect(scripts.join(" ; ")).toBe(
      tmuxSettingBatches(groups.map((group) => group))
        .map((batch) => batch[3])
        .join(" ; "),
    );
    for (const script of scripts) {
      const targets = [...script.matchAll(/ -t (%\d+) @([ab]) /gu)].map((m) => `${m[1]}${m[2]}`);
      expect(targets.length % 2).toBe(0);
      expect(targets[0]).toMatch(/a$/u);
      expect(targets.at(-1)).toMatch(/b$/u);
    }
  });

  it("never writes a raw line break: tmux drops blanks and comments after one", () => {
    expect(tmuxWord("a\n  # b\r")).toBe("'a'\\n'  # b'\\r");
    expect(tmuxWord("it's ''fine''")).toBe(`'it'\\''s '"''"'fine'"''"`);
    expect(tmuxWord("")).toBe("''");
    expect(tmuxWord("%if")).toBe("'%if'");
  });
});
