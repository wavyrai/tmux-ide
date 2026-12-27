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

const PANES = "%1 $0\n%3 $1\n%4 $1\n%3 $5\n%31 $2\n";

function recorder(clients: string, fail: (args: readonly string[]) => boolean = () => false) {
  const calls: (readonly string[])[] = [];
  const run = (args: readonly string[]) => {
    if (args[0] === "list-panes") return PANES;
    if (args[0] !== "list-clients" || fail(args)) calls.push(args);
    if (fail(args)) throw new Error("tmux refused");
    return args[0] === "list-clients" ? clients : "";
  };
  return { calls, run };
}

describe("respawnPaneHeld", () => {
  it("holds only control clients whose session shows the pane, and releases them with the respawn", async () => {
    const { calls, run } = recorder(
      "1 $1 off client-10\n0 $1 pause /dev/ttys001\n1 $5 pause client-11\n" +
        "1 $0 off client-12\n1 $2 off client-13\n",
    );
    await respawnPaneHeld(run, "%3", RESPAWN);
    expect(calls).toEqual([
      output("client-10", "off"),
      output("client-11", "pause"),
      [...RESPAWN, ";", ...output("client-10", "on"), ";", ...output("client-11", "continue")],
    ]);
  });

  it("also holds a client that comes to the pane while the others are held", async () => {
    const calls: (readonly string[])[] = [];
    let looks = 0;
    await respawnPaneHeld(
      (args) => {
        if (args[0] === "list-panes") return PANES;
        if (args[0] === "list-clients")
          return `1 $1 off client-10\n1 ${looks++ ? "$5" : "$0"} off client-12`;
        calls.push(args);
        return "";
      },
      "%3",
      RESPAWN,
    );
    expect(calls.slice(0, 2)).toEqual([output("client-10", "off"), output("client-12", "off")]);
    expect(calls).toHaveLength(3);
  });

  it("respawns plainly when no client's output can be held", async () => {
    for (const { calls, run } of [
      recorder(""),
      recorder("1 $0 off client-12"),
      recorder("", (args) => args[0] === "list-clients"),
      recorder("1 $1 off client-10", (args) => args.includes("%3:off")),
    ]) {
      await respawnPaneHeld(run, "%3", RESPAWN);
      expect(calls.at(-1)).toEqual(RESPAWN);
    }
  });

  it("releases every client when the respawn fails, and reports the failure", async () => {
    const { calls, run } = recorder(
      "1 $1 off client-10\n1 $5 pause client-11",
      (args) =>
        args[0] === "respawn-pane" || args.join(" ") === output("client-10", "on").join(" "),
    );
    await expect(respawnPaneHeld(run, "%3", RESPAWN)).rejects.toThrow("tmux refused");
    expect(calls.slice(-2)).toEqual([output("client-10", "on"), output("client-11", "continue")]);
  });
});
