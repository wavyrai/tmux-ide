import { describe, expect, it } from "vitest";
import { respawnPaneHeld } from "./respawn-pane-held.ts";

const RESPAWN = ["respawn-pane", "-k", "-t", "%3", "claude"];
const output = (client: string, state: string) => [
  "refresh-client",
  "-t",
  client,
  "-A",
  `%3:${state}`,
];

function recorder(clients: string, fail: (args: readonly string[]) => boolean = () => false) {
  const calls: (readonly string[])[] = [];
  const run = (args: readonly string[]) => {
    calls.push(args);
    if (fail(args)) throw new Error("tmux refused");
    return args[0] === "list-clients" ? clients : "";
  };
  return { calls, run };
}

describe("respawnPaneHeld", () => {
  it("holds the pane's output for control clients only, and releases it with the respawn", async () => {
    const { calls, run } = recorder("1 client-10\n0 /dev/ttys001\n1 client-11\n");
    await respawnPaneHeld(run, "%3", RESPAWN);
    expect(calls.slice(1)).toEqual([
      output("client-10", "off"),
      output("client-11", "off"),
      [...RESPAWN, ";", ...output("client-10", "on"), ";", ...output("client-11", "on")],
    ]);
  });

  it("respawns plainly when no client's output can be held", async () => {
    for (const { calls, run } of [
      recorder(""),
      recorder("", (args) => args[0] === "list-clients"),
      recorder("1 client-10", (args) => args.includes("%3:off")),
    ]) {
      await respawnPaneHeld(run, "%3", RESPAWN);
      expect(calls.at(-1)).toEqual(RESPAWN);
    }
  });

  it("releases every client when the respawn fails, and reports the failure", async () => {
    const { calls, run } = recorder(
      "1 client-10\n1 client-11",
      (args) =>
        args[0] === "respawn-pane" || args.join(" ") === output("client-10", "on").join(" "),
    );
    await expect(respawnPaneHeld(run, "%3", RESPAWN)).rejects.toThrow("tmux refused");
    expect(calls.slice(-2)).toEqual([output("client-10", "on"), output("client-11", "on")]);
  });
});
