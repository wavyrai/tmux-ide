import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { logger } from "./log.ts";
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
  vi.restoreAllMocks();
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

it.each([
  ["cut off", '{"remoteAccess":{"enabled":true,"token":"old-token"'],
  ["not JSON", "old-token"],
])("warns that a %s file keeps its token, without its content", (_name, content) => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  writeFileSync(settingsFile(), content);
  retireRemoteAccessSetting();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]![2]).toEqual({ path: settingsFile(), reason: "not valid JSON" });
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/old-token|remoteAccess/u);
  expect(readFileSync(settingsFile(), "utf-8")).toBe(content);
});

it("does not warn about a good or a missing file", () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  retireRemoteAccessSetting();
  writeFileSync(settingsFile(), '{"theme":"dusk"}');
  retireRemoteAccessSetting();
  expect(warn).not.toHaveBeenCalled();
});

it("removes only the settings copies that a crashed writer left", () => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const copy = (name: string) => writeFileSync(join(dir, name), '{"token":"old-token"}');
  const abandoned = `app-settings.json.${dead}.1766600000000.tmp`;
  const reusedPid = `app-settings.json.${process.pid}.1766600000001.tmp`;
  const beingWritten = `app-settings.json.${process.pid}.1766600000002.tmp`;
  const others = [
    `app-settings.json.${dead}.tmp`,
    `app-settings.json.${dead}.1766600000000.tmp.bak`,
    `my-app-settings.json.${dead}.1766600000000.tmp`,
    `app-settings.json.0.1766600000000.tmp`,
    `daemon.json.${dead}.1766600000000.tmp`,
  ];
  for (const name of [abandoned, reusedPid, beingWritten, ...others]) copy(name);
  utimesSync(join(dir, reusedPid), new Date(0), new Date(0));
  const folder = `app-settings.json.${dead}.1766600000003.tmp`;
  mkdirSync(join(dir, folder));
  const link = `app-settings.json.${dead}.1766600000004.tmp`;
  symlinkSync(join(dir, others[0]!), join(dir, link));

  retireRemoteAccessSetting();
  expect(readdirSync(dir).sort()).toEqual([beingWritten, ...others, folder, link].sort());
});
