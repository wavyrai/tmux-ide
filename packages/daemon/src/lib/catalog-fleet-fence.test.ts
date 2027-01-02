import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { readAdoptedFleetAsync } from "../command-center/discovery.ts";
import { liveSessionIdForNativeIdentity } from "./live-session-identity.ts";
import { createTmuxSessionMutationFence } from "./tmux-session-mutation-fence.ts";

// The catalog's read of all sessions (#709): inside a session mutation every
// command first checks that the selected session is still the same one.
describe("catalog fleet read", () => {
  const [pid, id, created] = ["4242", "$7", "1700000000"];
  const setup = () => {
    const fence = createTmuxSessionMutationFence();
    const tmux = vi.fn(async (args: readonly string[]) =>
      args.join(" ").includes("list-sessions") ? "alpha\t1\n" : "",
    );
    const run = fence.wrapAsync(tmux);
    return { fence, tmux, read: () => readAdoptedFleetAsync({ list: () => [] }, run) };
  };

  it("checks the session with each command inside a session mutation", async () => {
    const { fence, tmux, read } = setup();
    const fleet = await fence.execute({
      liveSessionId: liveSessionIdForNativeIdentity(pid, id, created),
      sessionName: "alpha",
      run: async () => `${pid}\t${id}\t${created}\talpha\n`,
      mutate: read,
    });
    expect(fleet?.map((session) => session.name)).toEqual(["alpha"]);
    expect(tmux.mock.calls.map(([args]) => args[0])).toEqual(["if-shell", "if-shell"]);
  });

  it("sends the commands as they are outside one", async () => {
    const { tmux, read } = setup();
    expect((await read())?.map((session) => session.name)).toEqual(["alpha"]);
    expect(tmux.mock.calls.map(([args]) => args[0])).toEqual(["list-sessions", "list-panes"]);
  });

  // No request reads the catalog inside a mutation today, so only the source shows this.
  it("gets that runner from the daemon", () => {
    const daemon = readFileSync(new URL("./daemon-embed.ts", import.meta.url), "utf8");
    expect(daemon).toMatch(
      /const fencedTmuxAsyncRunner = sessionMutationFence\.wrapAsync\(fleetFactsTmuxRunner\);/u,
    );
    expect(daemon).toMatch(
      /catalogFleet: async \(\) => \{(?:(?!\n {8}\},)[\s\S])*?readAdoptedFleetAsync\(\s*workspaceRegistry,\s*\(args\) => fencedTmuxAsyncRunner\(args,/u,
    );
  });
});
