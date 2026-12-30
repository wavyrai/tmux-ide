import { describe, expect, it } from "vitest";

import {
  applicationPaletteCommands,
  applicationPaletteKeyboardDisposition,
  applicationPaletteOwnsInput,
} from "./application-palette-input.ts";
import { shellProjection } from "../../../../test-support/application-shell-projection.ts";

describe("application-root-v2 palette input ownership", () => {
  it("blocks unhandled keys and paste while the palette owns input", () => {
    expect(applicationPaletteKeyboardDisposition({ name: "a" }, true, 0)).toEqual({
      kind: "block",
    });
    expect(applicationPaletteKeyboardDisposition({ name: "enter" }, true, 1)).toEqual({
      kind: "activate",
      command: "terminals",
    });
    expect(applicationPaletteKeyboardDisposition({ name: "a" }, false, 0)).toBeNull();
    expect(applicationPaletteOwnsInput(true)).toBe(true);
    expect(applicationPaletteOwnsInput(false)).toBe(false);
  });

  it("turns the semantic sidebar agent into a keyboard jump command", () => {
    const semantic = shellProjection({
      workspaceName: "workspace-main",
      paneId: "pane.agent",
      paletteReturn: { kind: "pane", paneId: "pane.agent", input: "terminal" },
      sessions: [{ name: "session-main", status: "working" }],
      activeSession: "session-main",
      agents: [{ paneId: "pane.agent", name: "Codex", status: "working" }],
    });
    const commands = applicationPaletteCommands(semantic);

    expect(commands.at(-1)).toEqual({
      kind: "jump-agent",
      sessionName: "session-main",
      paneId: "pane.agent",
      label: "Codex",
    });
    expect(
      applicationPaletteKeyboardDisposition({ name: "enter" }, true, commands.length - 1, commands),
    ).toEqual({ kind: "activate", command: commands.at(-1) });
  });
});
