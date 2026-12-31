import { TmuxError, type TmuxAnswer } from "@tmux-ide/tmux-bridge";
import { describe, expect, it, vi } from "vitest";
import { createDaemonPaneInput, type PaneInput } from "./daemon-pane-input.ts";

const LONG = "x".repeat(250);

function rig(command = "claude") {
  const state = { command, noInput: "", gone: false };
  const typed: string[] = [];
  const pauses: { ms: number; end: () => void }[] = [];
  /** What tmux says to the next `send-keys`, else that it did it. */
  const answers: TmuxAnswer[] = [];
  const ask = vi.fn(async (args: readonly string[]): Promise<TmuxAnswer> => {
    if (args.includes("list-panes"))
      return state.gone
        ? { answer: "no-session" }
        : {
            answer: "output",
            output: ["%1", "%2"]
              .map((id) => `${id}\t0\tAgent\t${state.command}\t80\t24\t1\t\t\t\t${state.noInput}\n`)
              .join(""),
          };
    const at = args.indexOf("-t");
    typed.push(`${args[at + 1]} ${args.at(-1)}`);
    return answers.shift() ?? { answer: "output", output: "" };
  });
  const pause = (ms: number) => new Promise<void>((end) => pauses.push({ ms, end }));
  const input = createDaemonPaneInput({ ask, pause });
  const send = (text: string, more: Partial<PaneInput> = {}) =>
    input.send({ session: "work", paneId: "%1", text, enter: true, message: true, ...more });
  const goOn = async (ms: number) => {
    await vi.waitFor(() => expect(pauses).toHaveLength(1));
    const [now] = pauses.splice(0);
    expect(now!.ms).toBe(ms);
    now!.end();
  };
  const fails = (code: ConstructorParameters<typeof TmuxError>[1], stderr = "") =>
    answers.push({
      answer: "unknown",
      error: new TmuxError("tmux said so", code, { cause: Object.assign(new Error(), { stderr }) }),
    });
  return { state, typed, pauses, answers, ask, input, send, goOn, fails };
}

describe("typing into a pane of the daemon's server (#1238)", () => {
  it("sends each long message to one agent whole, with its Enters, in order", async () => {
    const r = rig();
    const sent = [r.send(`a${LONG}`), r.send(`b${LONG}`), r.send("c\nd")];
    await r.goOn(5_000);
    await r.goOn(2_000);
    await r.goOn(5_000);
    expect(r.typed).toEqual([`%1 a${LONG}`, "%1 Enter", "%1 Enter", `%1 b${LONG}`, "%1 Enter"]);
    await r.goOn(2_000);
    await r.goOn(150);
    expect(await Promise.all(sent)).toEqual(
      Array.from({ length: 3 }, () => ({ result: "sent", busyStatus: "agent" })),
    );
    expect(r.typed.slice(5)).toEqual(["%1 Enter", "%1 c d", "%1 Enter"]);
  });

  it("forgets a pane once nothing waits for it", async () => {
    const r = rig("zsh");
    const forget = vi.spyOn(Map.prototype, "delete");
    try {
      await Promise.all([r.send("a"), r.send("b")]);
      await vi.waitFor(() => expect(forget.mock.calls).toEqual([["%1"]]));
    } finally {
      forget.mockRestore();
    }
  });

  it("lets another pane go on meanwhile", async () => {
    const r = rig();
    const first = r.send(LONG);
    await vi.waitFor(() => expect(r.pauses).toHaveLength(1));
    expect(await r.send("now", { paneId: "%2", message: false })).toMatchObject({ result: "sent" });
    expect(r.typed).toEqual([`%1 ${LONG}`, "%2 now", "%2 Enter"]);
    await r.goOn(5_000);
    await r.goOn(2_000);
    await first;
  });

  it("looks at the pane again when it is its turn", async () => {
    const r = rig();
    const first = r.send("a");
    const [second, third] = [r.send("b"), r.send("c")];
    await vi.waitFor(() => expect(r.pauses).toHaveLength(1));
    r.state.noInput = "pane_in_mode";
    await r.goOn(150);
    await first;
    expect(await second).toEqual({
      result: "no-input",
      message: expect.stringContaining("Nothing was sent"),
    });
    r.state.gone = true;
    expect(await third).toMatchObject({ result: expect.stringMatching(/no-input|no-pane/u) });
    expect(await r.send("d")).toEqual({ result: "no-pane" });
    expect(r.typed).toEqual(["%1 a", "%1 Enter"]);
  });

  it("types nothing for a caller who gave up, but ends what it began", async () => {
    const r = rig();
    const [one, two] = [new AbortController(), new AbortController()];
    const since = performance.now() - 1_100;
    const first = r.send("a", { caller: { signal: one.signal, since } });
    const second = r.send("b", { caller: { signal: two.signal, since } });
    await vi.waitFor(() => expect(r.pauses).toHaveLength(1));
    one.abort();
    two.abort();
    await r.goOn(150);
    expect(await first).toMatchObject({ result: "sent" });
    expect(await second).toEqual({ result: "caller-left" });
    expect(r.typed).toEqual(["%1 a", "%1 Enter"]);
  });

  it("types for a caller who left at once, without waiting for the answer", async () => {
    const r = rig("zsh");
    const caller = { signal: AbortSignal.abort(), since: performance.now() };
    expect(await r.send("a", { caller })).toMatchObject({ result: "sent" });
    expect(r.typed).toEqual(["%1 a", "%1 Enter"]);
  });

  it("gives a text the time that it can need, and passes one like -l as text", async () => {
    const r = rig("zsh");
    await r.send("-l");
    const typing = r.ask.mock.calls.filter(([args]) => args.includes("send-keys"));
    expect(typing).toEqual([
      [["-u", "send-keys", "-t", "%1", "-l", "--", "-l"], 10_000],
      [["-u", "send-keys", "-t", "%1", "Enter"], 10_000],
    ]);
  });

  it("says what is known after a failure, and types nothing again", async () => {
    const r = rig("zsh");
    r.fails("TMUX_TIMEOUT");
    expect(await r.send("a")).toMatchObject({
      result: "unknown",
      error: { message: expect.stringContaining("It isn't known whether the text arrived") },
    });
    r.fails("TMUX_ERROR", "server exited unexpectedly");
    expect(await r.send("b")).toMatchObject({ result: "unknown" });
    r.fails("TMUX_UNAVAILABLE");
    expect(await r.send("c")).toMatchObject({
      result: "nothing-sent",
      error: { message: expect.stringContaining("Nothing was sent to pane %1") },
    });
    r.answers.push({ answer: "no-session" });
    expect(await r.send("d")).toMatchObject({ result: "nothing-sent" });
    expect(r.typed).toEqual(["%1 a", "%1 b", "%1 c", "%1 d"]);
    r.answers.push({ answer: "output", output: "" });
    r.fails("TMUX_UNAVAILABLE");
    expect(await r.send("e")).toMatchObject({
      result: "without-enter",
      error: { message: expect.stringContaining("Enter was not sent") },
    });
    r.answers.push({ answer: "output", output: "" });
    r.fails("TMUX_TIMEOUT");
    expect(await r.send("f")).toMatchObject({
      result: "unknown",
      error: { message: expect.stringContaining("whether Enter arrived") },
    });
    // A failure holds up nobody.
    expect(await r.send("g")).toEqual({ result: "sent", busyStatus: "idle" });
  });

  it("throws the reason when tmux doesn't say which panes there are", async () => {
    const r = rig();
    const error = new TmuxError("no answer", "TMUX_TIMEOUT");
    r.ask.mockResolvedValue({ answer: "unknown", error });
    await expect(r.input.panes("work")).rejects.toBe(error);
    const [first, second] = [r.send("a"), r.send("b", { message: false })];
    await expect(first).rejects.toBe(error);
    await expect(second).rejects.toBe(error);
    expect(r.typed).toEqual([]);
  });

  it("goes on with the next one when the one before it couldn't look", async () => {
    const r = rig("zsh");
    r.ask.mockResolvedValueOnce({ answer: "unknown", error: new TmuxError("no", "TMUX_TIMEOUT") });
    const [first, second] = [r.send("a"), r.send("b")];
    await expect(first).rejects.toThrow("no");
    expect(await second).toMatchObject({ result: "sent" });
    expect(r.typed).toEqual(["%1 b", "%1 Enter"]);
  });

  it("types a text as it is, also into an agent", async () => {
    const r = rig();
    await r.send("a\nb ", { message: false, enter: false });
    expect(r.typed).toEqual(["%1 a\nb "]);
    await r.send(LONG, { message: false });
    expect(r.typed.slice(1)).toEqual([`%1 ${LONG}`, "%1 Enter"]);
  });
});
