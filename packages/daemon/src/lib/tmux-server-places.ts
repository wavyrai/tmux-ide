import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { logger } from "./log.ts";
import type { TmuxServerRegistration } from "./tmux-server-owners.ts";
import { unixSocketPlace } from "./unix-socket-authority.ts";

const FileSchema = z.object({ version: z.literal(1), places: z.record(z.string(), z.string()) });

export const newTmuxServerId = (): string => `tmux-server.${randomUUID().replaceAll("-", "")}`;

/**
 * Where the socket of each saved server really was, by the server's id. A saved
 * path can go through a link, and a link can lead to another server later: that
 * one must not get the id (#1269). This is a file of its own, because an older
 * daemon refuses the list of servers when that has a field it doesn't know.
 */
export function createTmuxServerPlaces(
  file: string,
  pathOf: (selector: TmuxServerRegistration["selector"]) => string,
) {
  let places: Readonly<Record<string, string>> = {};
  try {
    places = FileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).places;
  } catch {
    // Nothing is remembered: an older daemon saved the list, or none did.
  }
  const now = ({ selector }: TmuxServerRegistration) => unixSocketPlace(pathOf(selector));
  return {
    /** The saved servers, with a new id for each whose path leads somewhere else now. */
    settle(saved: readonly TmuxServerRegistration[]): TmuxServerRegistration[] {
      return saved.map((entry) => {
        const [before, place] = [places[entry.serverId], now(entry)];
        const moved = before !== undefined && place !== null && before !== place;
        return moved ? { ...entry, serverId: newTmuxServerId() } : entry;
      });
    },
    /** Whether this server is known to be at that place. */
    isAt: ({ serverId }: TmuxServerRegistration, place: string | null): boolean =>
      place !== null && places[serverId] === place,
    /** The first place that is known for an id stays: its link can have changed since. */
    remember(saved: readonly TmuxServerRegistration[]): void {
      const next: Record<string, string> = {};
      for (const entry of saved) {
        const place = places[entry.serverId] ?? now(entry);
        if (place !== null) next[entry.serverId] = place;
      }
      if (JSON.stringify(next) === JSON.stringify(places)) return;
      places = next;
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(temporary, `${JSON.stringify({ version: 1, places }, null, 2)}\n`, {
          mode: 0o600,
          flag: "wx",
        });
        renameSync(temporary, file);
      } catch (error) {
        rmSync(temporary, { force: true });
        logger.warn("tmux-server-owners", "the places of the servers could not be saved", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
