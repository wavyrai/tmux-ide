import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSetRemoteAccessHandler } from "./app-set-remote-access.ts";

const OFF = { enabled: false, url: null, token: null, qrPayload: null };

describe("app.setRemoteAccess", () => {
  let dir: string;
  let path: string;
  const previous = { home: process.env.TMUX_IDE_HOME, settings: process.env.TMUX_IDE_SETTINGS_DIR };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tmux-ide-remote-switch-"));
    path = join(dir, "app-settings.json");
    process.env.TMUX_IDE_HOME = dir;
    process.env.TMUX_IDE_SETTINGS_DIR = dir;
  });

  afterEach(() => {
    if (previous.home === undefined) delete process.env.TMUX_IDE_HOME;
    else process.env.TMUX_IDE_HOME = previous.home;
    if (previous.settings === undefined) delete process.env.TMUX_IDE_SETTINGS_DIR;
    else process.env.TMUX_IDE_SETTINGS_DIR = previous.settings;
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses on, names SSH and writes no settings", async () => {
    await expect(appSetRemoteAccessHandler({ enabled: true })).rejects.toMatchObject({
      code: "remote_access_removed",
      message: expect.stringContaining("SSH"),
    });
    expect(existsSync(path)).toBe(false);
  });

  it("turns off, deletes the token and keeps the other settings", async () => {
    writeFileSync(
      path,
      JSON.stringify({ theme: "dusk", remoteAccess: { enabled: true, token: "old" } }),
    );
    expect(await appSetRemoteAccessHandler({ enabled: false })).toEqual(OFF);
    expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
      theme: "dusk",
      remoteAccess: { enabled: false, token: null },
    });
    expect(await appSetRemoteAccessHandler({ enabled: false })).toEqual(OFF);
  });
});
