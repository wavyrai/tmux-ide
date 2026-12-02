import { describe, expect, it } from "vitest";
import { COHESION_FIXTURE_V1, CohesionFixtureV1SchemaZ } from "../cohesion-fixture.ts";

/**
 * S6 (#896): a sidebar agent that is a chat carries `chat: { statusText }`,
 * sent only to a client that asks with `chats=1`. The field is optional, so
 * an agent without it parses as before.
 */
function withFirstAgent(change: Record<string, unknown>): unknown {
  const fixture = structuredClone(COHESION_FIXTURE_V1) as unknown as {
    workspace: { sidebar: { agents: Array<Record<string, unknown>> } };
  };
  Object.assign(fixture.workspace.sidebar.agents[0]!, change);
  return fixture;
}

describe("a sidebar agent's chat field", () => {
  it("is accepted with the permission title or null, and may be left out", () => {
    for (const chat of [{ statusText: "Run rm -rf build" }, { statusText: null }]) {
      const parsed = CohesionFixtureV1SchemaZ.parse(withFirstAgent({ chat }));
      expect(parsed.workspace.sidebar.agents[0]!.chat).toEqual(chat);
    }
    expect(
      CohesionFixtureV1SchemaZ.parse(COHESION_FIXTURE_V1).workspace.sidebar.agents[0],
    ).not.toHaveProperty("chat");
  });

  it("refuses an unknown key, an empty or overlong text, and a chat that is not an object", () => {
    for (const chat of [
      { statusText: null, title: "x" },
      { statusText: "" },
      { statusText: "x".repeat(161) },
      {},
      true,
    ]) {
      expect(
        CohesionFixtureV1SchemaZ.safeParse(withFirstAgent({ chat })).success,
        JSON.stringify(chat),
      ).toBe(false);
    }
  });
});
