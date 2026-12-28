import type { SessionKey } from "../src/terminal/session-runtime/session-key.ts";

/** For tests with stand-in sessions that keep their name: each is known at once. */
export const testSessionKeys = {
  knownSessionKey: (sessionName: string) => `live-session.${sessionName}` as SessionKey,
  findSessionKeys: async () => new Map<string, SessionKey>(),
};
