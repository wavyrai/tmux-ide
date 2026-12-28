/* @jsxImportSource @opentui/solid */
import { expect, it } from "bun:test";
import { MouseButtons } from "@opentui/core/testing";
import { useKeyboard } from "@opentui/solid";
import { createSemanticThemeSnapshot } from "../theme.ts";
import { renderForTest } from "../testing/renderer-harness.test.ts";
import { Button } from "../ui/button.tsx";
import { observePersonInput } from "./application-root-renderer.ts";

async function app() {
  const seen: string[] = [];
  const setup = await renderForTest(
    () => {
      useKeyboard((event) => {
        seen.push(`app:${event.name}`);
        event.stopPropagation();
      });
      return (
        <box width={30} height={6}>
          <Button
            label="Home"
            theme={createSemanticThemeSnapshot({ mode: "dark" })}
            onPress={() => seen.push("button")}
          />
        </box>
      );
    },
    { width: 30, height: 6 },
  );
  const stop = observePersonInput(setup.renderer, () => seen.push("input"));
  await setup.renderOnce();
  return { ...setup, seen, stop };
}

it("reports keys, including Escape, before the app acts on them, and pastes", async () => {
  const { seen, mockInput, renderer } = await app();
  mockInput.pressKey("F5");
  expect(seen).toEqual(["input", "app:f5"]);
  seen.length = 0;
  mockInput.pressEscape();
  await Bun.sleep(100);
  expect(seen).toEqual(["input", "app:escape"]);
  seen.length = 0;
  await mockInput.pasteBracketedText("zoo");
  expect(seen).toEqual(["input"]);
  renderer.destroy();
});

it("reports a click on a button that keeps the press to itself, and the wheel", async () => {
  const { seen, mockMouse, captureCharFrame, renderer } = await app();
  await mockMouse.click(captureCharFrame().split("\n")[0]!.indexOf("Home"), 0, MouseButtons.LEFT);
  expect(seen).toEqual(["button", "input"]);
  seen.length = 0;
  await mockMouse.scroll(5, 4, "down");
  expect(seen).toEqual(["input"]);
  renderer.destroy();
});

it("reports neither a moving pointer nor anything after it was stopped", async () => {
  const { seen, mockMouse, mockInput, stop, renderer } = await app();
  await mockMouse.moveTo(6, 4);
  await mockMouse.moveTo(12, 3);
  expect(seen).toEqual([]);
  stop();
  await mockMouse.click(5, 4, MouseButtons.LEFT);
  mockInput.pressKey("a");
  expect(seen).toEqual(["app:a"]);
  renderer.destroy();
});
