import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSettingsPath, readAppSettings, writeAppSettings } from "./app-settings.ts";

describe("app settings", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tmux-ide-settings-"));
    process.env.TMUX_IDE_SETTINGS_DIR = dir;
  });

  afterEach(() => {
    delete process.env.TMUX_IDE_SETTINGS_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the default when the settings file is missing", () => {
    expect(readAppSettings()).toEqual({
      remoteAccess: { enabled: false, token: null },
    });
  });

  it("writes and reads settings round-trip", () => {
    writeAppSettings({ remoteAccess: { enabled: true, token: "tok_123" } });

    expect(readAppSettings()).toEqual({
      remoteAccess: { enabled: true, token: "tok_123" },
    });
  });

  it("writes atomically through a temp file rename", () => {
    writeAppSettings({ remoteAccess: { enabled: true, token: "tok_abc" } });

    const path = appSettingsPath();
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("tok_abc");
    expect(readFileSync(path, "utf-8")).not.toContain(".tmp");
  });

  it("keeps the token readable by its owner only, also in a file from before", () => {
    const mode = () => statSync(appSettingsPath()).mode & 0o777;
    const umask = process.umask(0o022);
    try {
      writeAppSettings({ remoteAccess: { enabled: true, token: "tok_new" } });
      expect(mode()).toBe(0o600);

      chmodSync(appSettingsPath(), 0o644);
      writeAppSettings({ remoteAccess: { enabled: false, token: "tok_new" } });
      expect(mode()).toBe(0o600);
    } finally {
      process.umask(umask);
    }
  });
});
