import { expect, it } from "vitest";
import { paneSendKinds, paneSendParts } from "./pane-send-text.ts";

it("pastes a text with Enter, and types a short one without", () => {
  expect(paneSendParts({ text: "a", submit: true })).toEqual({ pasted: "a", typed: "" });
  const short = "é".repeat(1_000);
  expect(paneSendParts({ text: short, submit: false })).toEqual({ pasted: "", typed: short });
  expect(paneSendKinds({ text: short, submit: false })).toEqual(["send-keys"]);
});

it.each(["b", "\n", "é", "🙂"])("types only the last character of a long text: %j", (last) => {
  const intent = { text: `${"a".repeat(2_000)}${last}`, submit: false };
  expect(paneSendParts(intent)).toEqual({ pasted: "a".repeat(2_000), typed: last });
  expect(paneSendKinds(intent)).toEqual(["paste-buffer", "send-keys"]);
});
