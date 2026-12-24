/**
 * Up to 2.9.32 a remote-access switch made the daemon listen on the network
 * and accept a shared token. Both are gone. This clears what an old settings
 * file still holds, and leaves one notice for whoever had it on.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appSettingsPath, readAppSettings, writeAppSettings } from "./app-settings.ts";
import { logger } from "./log.ts";
import { runtimeOwnedPath } from "./runtime-namespace.ts";
import { stateHome } from "./state-home.ts";

export const REMOTE_ACCESS_REMOVED_MESSAGE =
  "Remote access over the network has been removed from tmux-ide. " +
  "Use SSH: run `tmux-ide app --ssh user@host` on your other computer.";

const REMOTE_ACCESS_NOTICE = `tmux-ide: remote access was on for this machine. This version removes it.
The daemon now accepts connections from this machine only, and the old token no longer works.
To reach this machine from another computer, use SSH. Run this there, with this machine's SSH address:
  tmux-ide app --ssh user@host
More: https://tmux-ide.com/docs/remote-machines
`;

function pendingNoticePath(): string {
  return runtimeOwnedPath(join(stateHome(), "remote-access-removed.pending"));
}

function shownNoticePath(): string {
  return runtimeOwnedPath(join(stateHome(), "remote-access-removed.shown"));
}

function queueNotice(): void {
  if (existsSync(shownNoticePath())) return;
  const path = pendingNoticePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

/** Turn the old switch off and delete its token from disk. Never throws. */
export function retireRemoteAccessSetting(): void {
  try {
    const settings = readAppSettings();
    const { enabled, token } = settings.remoteAccess;
    if (!enabled && token === null) return;
    if (enabled) {
      try {
        // Before the write below: after it, nothing says that the switch was on.
        queueNotice();
      } catch (error) {
        logger.warn("remote-access", "could not save the notice that remote access is removed", {
          error: String(error),
        });
      }
    }
    writeAppSettings({ ...settings, remoteAccess: { enabled: false, token: null } });
    logger.info("remote-access", "removed the old remote-access setting and its token", {
      wasOn: enabled,
    });
  } catch (error) {
    logger.warn(
      "remote-access",
      "could not remove the old remote-access token from the settings file; it no longer works, delete it by hand",
      { path: appSettingsPath(), error: String(error) },
    );
  }
}

/**
 * The notice, for the one caller that gets to show it, or null. The rename has
 * one winner, so two commands at the same time print it once.
 */
export function takeRemoteAccessNotice(): string | null {
  try {
    renameSync(pendingNoticePath(), shownNoticePath());
    return REMOTE_ACCESS_NOTICE;
  } catch {
    return null;
  }
}
