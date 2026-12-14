import { describe, expect, it } from "vitest";
import {
  CLAUDE_HOST_SESSION,
  DAEMON_PRIVATE,
  KEPT,
  OTHER_HOST,
} from "./__fixtures__/agent-env-names.js";
import { agentEnvironment } from "./agent-env.js";

function plant(names: readonly string[]): NodeJS.ProcessEnv {
  return Object.fromEntries(names.map((name) => [name, `planted-${name}`]));
}

describe("agentEnvironment", () => {
  it("keeps the rest of the host environment as it is", () => {
    expect(agentEnvironment({ ...KEPT })).toEqual(KEPT);
  });

  it("drops every TMUX*, TMUX_IDE_* and JWT_* name", () => {
    expect(agentEnvironment({ ...KEPT, ...plant(DAEMON_PRIVATE) })).toEqual(KEPT);
  });

  it.each(CLAUDE_HOST_SESSION)("drops the Claude host-session variable %s", (name) => {
    expect(agentEnvironment({ ...KEPT, ...plant([name]) })).toEqual(KEPT);
  });

  it.each(OTHER_HOST)("drops %s", (name) => {
    expect(agentEnvironment({ ...KEPT, ...plant([name]) })).toEqual(KEPT);
  });

  it("drops all of them at once and skips unset names", () => {
    const host = {
      ...KEPT,
      ...plant([...DAEMON_PRIVATE, ...CLAUDE_HOST_SESSION, ...OTHER_HOST]),
      UNSET: undefined,
    };
    expect(agentEnvironment(host)).toEqual(KEPT);
  });
});
