import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { retireRemoteAccessSetting, takeRemoteAccessNotice } from "./remote-access-removal.ts";

let dir: string;
const previous = { home: process.env.TMUX_IDE_HOME, settings: process.env.TMUX_IDE_SETTINGS_DIR };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tmux-ide-notice-"));
  process.env.TMUX_IDE_HOME = dir;
  process.env.TMUX_IDE_SETTINGS_DIR = dir;
});
afterEach(() => {
  for (const [key, value] of [
    ["TMUX_IDE_HOME", previous.home],
    ["TMUX_IDE_SETTINGS_DIR", previous.settings],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const settingsFile = () => join(dir, "app-settings.json");
const save = (remoteAccess: unknown) =>
  writeFileSync(settingsFile(), JSON.stringify({ remoteAccess }));

it("tells someone who had it on once, also after more starts", () => {
  save({ enabled: true, token: "old-token" });
  retireRemoteAccessSetting();
  const notice = takeRemoteAccessNotice();
  expect(notice).toContain("tmux-ide app --ssh");
  expect(notice).not.toContain("old-token");
  expect(takeRemoteAccessNotice()).toBeNull();

  // The setting is on again, for example because the file could not be changed.
  save({ enabled: true, token: "old-token" });
  retireRemoteAccessSetting();
  expect(takeRemoteAccessNotice()).toBeNull();
});

it("keeps the notice until it is shown", () => {
  save({ enabled: true, token: "old-token" });
  retireRemoteAccessSetting();
  retireRemoteAccessSetting();
  expect(takeRemoteAccessNotice()).not.toBeNull();
});

it("says nothing when it was off, and still deletes a leftover token", () => {
  save({ enabled: false, token: "leftover" });
  retireRemoteAccessSetting();
  expect(readFileSync(settingsFile(), "utf-8")).not.toContain("leftover");
  expect(takeRemoteAccessNotice()).toBeNull();
});
