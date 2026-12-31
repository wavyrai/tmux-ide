import { type TmuxAnswer, TmuxError } from "@tmux-ide/tmux-bridge";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { daemonSessionCwd, daemonSessionPresence, endDaemonSession } from "./daemon-sessions.ts";
import { askTmuxHereAsync } from "./tmux-here.ts";

vi.mock("./tmux-here.ts", () => ({ askTmuxHereAsync: vi.fn() }));

const output = (text = ""): TmuxAnswer => ({ answer: "output", output: text });
const unknown = (code: string): TmuxAnswer => ({
  answer: "unknown",
  error: new TmuxError("says why", code),
});
const late = unknown("TMUX_TIMEOUT");

/** What tmux answers to each command; the names of those asked, in order. */
let asked: string[][];
const answers = (given: Record<string, TmuxAnswer>) => {
  asked = [];
  vi.mocked(askTmuxHereAsync).mockImplementation(async (args) => {
    const command = args.find((arg) => !arg.startsWith("-"))!;
    asked.push([...args]);
    if (!given[command]) throw new Error(`nobody expected ${command}`);
    return given[command];
  });
};
const commands = () => asked.map((args) => args.find((arg) => !arg.startsWith("-")));

let kill: ReturnType<typeof vi.spyOn>;
beforeEach(() => (kill = vi.spyOn(process, "kill").mockReturnValue(true)));
afterEach(() => vi.restoreAllMocks());

it("ends exactly this session, after its monitor", async () => {
  answers({
    "list-sessions": output("work-long\nwork\n"),
    "show-option": output("4321\n"),
    "kill-session": output(),
  });
  expect(await endDaemonSession("work")).toEqual({ result: "ended" });
  expect(commands()).toEqual(["list-sessions", "show-option", "kill-session"]);
  expect(asked.at(-1)).toEqual(["kill-session", "-t", "=work:"]);
  // A session with many programs takes longer to end than a question to answer.
  expect(vi.mocked(askTmuxHereAsync).mock.calls.at(-1)![1]).toBe(10_000);
  expect(kill.mock.calls).toEqual([[-4321, "SIGTERM"]]);
});

it("finds nothing to end behind a longer name, or without a server", async () => {
  answers({ "list-sessions": output("work-long\n") });
  expect(await endDaemonSession("work")).toEqual({ result: "not-running" });
  answers({ "list-sessions": { answer: "no-server" } });
  expect(await endDaemonSession("work")).toEqual({ result: "not-running" });
});

it("says that it ended nothing when tmux doesn't answer before that", async () => {
  answers({ "list-sessions": late });
  expect(await endDaemonSession("work")).toMatchObject({ result: "not-asked" });
  answers({ "list-sessions": output("work\n"), "show-option": late });
  expect(await endDaemonSession("work")).toMatchObject({ result: "not-asked" });
  expect(kill).not.toHaveBeenCalled();
});

it.each([
  ["TMUX_TIMEOUT", "unknown"],
  ["TMUX_ERROR", "unknown"],
  ["TMUX_UNAVAILABLE", "not-asked"],
])("tells after %s whether tmux can still end it, and asks once", async (code, result) => {
  answers({
    "list-sessions": output("work\n"),
    "show-option": output(),
    "kill-session": unknown(code),
  });
  expect(await endDaemonSession("work")).toMatchObject({ result, error: { code } });
  expect(commands().filter((command) => command === "kill-session")).toHaveLength(1);
});

it("counts a session that ended by itself as not running", async () => {
  answers({
    "list-sessions": output("work\n"),
    "show-option": output(),
    "kill-session": { answer: "no-session" },
  });
  expect(await endDaemonSession("work")).toEqual({ result: "not-running" });
});

it("uses the id for a name that only an id can say", async () => {
  vi.mocked(askTmuxHereAsync).mockImplementation(async (args) => {
    if (args.includes("#{session_id} #{session_name}")) return output("$3 a:b\n");
    return output(args.includes("list-sessions") ? "a:b\n" : "");
  });
  expect(await endDaemonSession("a:b")).toEqual({ result: "ended" });
  expect(vi.mocked(askTmuxHereAsync).mock.calls.at(-1)![0]).toEqual(["kill-session", "-t", "$3:"]);
});

it("never takes silence for a session that isn't there", async () => {
  answers({ "list-sessions": late, "display-message": late });
  expect(await daemonSessionPresence("work")).toMatchObject({ running: null });
  await expect(daemonSessionCwd("work")).rejects.toMatchObject({ code: "TMUX_TIMEOUT" });
  answers({ "display-message": { answer: "no-session" } });
  expect(await daemonSessionCwd("work")).toBeNull();
  answers({ "display-message": output("/a b \n") });
  expect(await daemonSessionCwd("work")).toBe("/a b ");
});
