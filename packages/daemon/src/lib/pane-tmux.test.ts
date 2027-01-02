import { describe, expect, it, vi } from "vitest";
import { createPaneTmux, PaneCommandRefused } from "./pane-tmux.ts";

const server = { pid: "10", startTime: "20" };
const session = { id: "$1", created: "30", name: "work" };
const failure = (stderr: string, code: unknown = 1) =>
  Object.assign(new Error("Command failed"), { code, stderr });

/** `answer` gets the refusal text of the command, to answer as a tmux that refused it. */
function rig(answer: (refusal: string, call: number) => string) {
  const run = vi.fn(async (args: readonly string[], _signal?: AbortSignal, _options?: unknown) =>
    answer(/'([0-9a-f]{16}) /u.exec(args.at(-1)!)![1]!, run.mock.calls.length),
  );
  return { run, tmux: createPaneTmux({ run, server, session: () => session }) };
}
const command = { paneId: "%1", commands: [["send-keys", "-t", "%1", "-l", "--", "it's ;"]] };
const reasonOf = (work: Promise<unknown>) =>
  work.then(
    () => "ran",
    (error: unknown) => (error instanceof PaneCommandRefused ? error.reason : "unknown"),
  );

describe("createPaneTmux", () => {
  it("puts every check and the commands in one tmux command", async () => {
    const { run, tmux } = rig(() => "");
    await tmux.run({ ...command, ordered: true });
    expect(run).toHaveBeenCalledOnce();
    const args = run.mock.calls[0]![0];
    expect(args.slice(0, 4)).toEqual(["if-shell", "-F", "-t", "=work:.%1"]);
    for (const check of [
      "#{==:#{pid},10}",
      "#{==:#{start_time},20}",
      "#{==:#{session_id},$1}",
      "#{==:#{session_created},30}",
      "#{@tmux_ide_order}",
    ])
      expect(args[4]).toContain(check);
    expect(args[5]).toMatch(
      /^set-option -p -t %1 @tmux_ide_order [0-9]{13} ; send-keys -t %1 -l -- 'it'\\''s ;'$/u,
    );
  });

  it("goes on from a higher number on the pane once, and no more than once", async () => {
    const newest = Date.now() + 1_000_000;
    const higher = rig((refusal, call) =>
      call === 1 ? `${refusal} 10 20 $1 30 alive ${newest}` : "",
    );
    expect(await reasonOf(higher.tmux.run({ ...command, ordered: true }))).toBe("ran");
    expect(higher.run.mock.calls[1]![0][5]).toContain(`@tmux_ide_order ${newest + 1} ;`);

    const always = rig((refusal) => `${refusal} 10 20 $1 30 alive ${newest}`);
    expect(await reasonOf(always.tmux.run({ ...command, ordered: true }))).toBe("out-of-order");
    expect(always.run).toHaveBeenCalledTimes(2);
  });

  it("checks what an action needs, and says when that no longer holds", async () => {
    const changed = rig((refusal) => `${refusal} 10 20 $1 30 `);
    const require = ["#{==:#{window_panes},2}"];
    expect(await reasonOf(changed.tmux.run({ ...command, ordered: false, require }))).toBe(
      "state-changed",
    );
    expect(changed.run).toHaveBeenCalledOnce();
    expect(changed.run.mock.calls[0]![0][4]).toContain(require[0]);
  });

  it("doesn't take a missing pane for a refusal after a command that closes it", async () => {
    const run = async () => {
      throw failure("can't find pane: %1");
    };
    const tmux = createPaneTmux({ run, server, session: () => null });
    expect(await reasonOf(tmux.run({ ...command, ordered: false }))).toBe("not-delivered");
    expect(await reasonOf(tmux.run({ ...command, ordered: false, removesPane: true }))).toBe(
      "unknown",
    );
  });

  it("runs on a session by its id, and tells a missing one apart", async () => {
    const run = vi.fn(
      async (args: readonly string[]) => `${/'([0-9a-f]{16}) /u.exec(args.at(-1)!)![1]!} 10 20   `,
    );
    const tmux = createPaneTmux({ run, server, session: () => null });
    const commands = [["kill-session", "-t", "$1"]];
    expect(
      await reasonOf(tmux.runOnSession({ sessionName: "work", sessionId: "$1", commands })),
    ).toBe("session-missing");
    expect(run.mock.calls[0]![0][3]).toBe("$1:");
    expect(run.mock.calls[0]![0][4]).toContain("#{==:#{session_id},$1}");
    const authorize = () => {
      throw new Error("stale credential");
    };
    expect(await reasonOf(tmux.runOnSession({ sessionName: "work", commands, authorize }))).toBe(
      "not-authorized",
    );
    const later = async () => authorize();
    expect(
      await reasonOf(tmux.runOnSession({ sessionName: "work", commands, authorize: later })),
    ).toBe("not-authorized");
    expect(run).toHaveBeenCalledOnce();
  });

  it("tells a changed server and a changed session apart", async () => {
    const other = rig((refusal) => `${refusal} 11 20 $1 30 `);
    expect(await reasonOf(other.tmux.run({ ...command, ordered: false }))).toBe("server-changed");
    const renamed = rig((refusal) => `${refusal} 10 20 $2 30 `);
    expect(await reasonOf(renamed.tmux.run({ ...command, ordered: false }))).toBe(
      "session-changed",
    );
    await expect(renamed.tmux.listPanes("work", "x")).rejects.toThrow(PaneCommandRefused);
  });

  it("asks right before the command whether the caller still may, also the second time", async () => {
    const cause = new Error("stale");
    const { run, tmux } = rig((refusal) => `${refusal} 10 20 $1 30 alive 9999999999999`);
    let checks = 0;
    const authorize = () => {
      if (++checks === 2) throw cause;
    };
    const error = await tmux.run({ ...command, ordered: true, authorize }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "not-authorized", cause });
    expect(run).toHaveBeenCalledOnce();
    const later = () => Promise.reject(cause);
    expect(
      await tmux.run({ ...command, ordered: true, authorize: later }).catch((e: unknown) => e),
    ).toMatchObject({ reason: "not-authorized", cause });
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    [failure("can't find pane: %1\n"), "not-delivered"],
    [failure("no such pane: %1\n"), "not-delivered"],
    [failure("target pane has exited\n"), "not-delivered"],
    [failure("command too long\n"), "not-delivered"],
    [failure("no server running on /tmp/x\n"), "not-delivered"],
    [Object.assign(new Error("x"), { code: "ENOENT", syscall: "spawn tmux" }), "not-delivered"],
    // A user's hook can say these after the text went in.
    [failure("can't find pane: %7\n"), "unknown"],
    [failure("unknown command: nope\n"), "unknown"],
    // The server went away, or never answered.
    [failure("lost server\n"), "unknown"],
    [failure("server exited unexpectedly\n"), "unknown"],
    [failure("", null), "unknown"],
    [new Error("Tmux read cancelled or deadline exceeded"), "unknown"],
  ])("reads %s as %s", async (error, reason) => {
    const { tmux } = rig(() => {
      throw error;
    });
    expect(await reasonOf(tmux.run({ ...command, ordered: true }))).toBe(reason);
  });

  it("puts text in a buffer first, and never in a command", async () => {
    const { run, tmux } = rig(() => "");
    const buffer = { name: "b", text: "  # it's\n\tx" };
    await tmux.run({ ...command, ordered: true, types: true, buffer });
    const [args, , options] = run.mock.calls[0]!;
    expect(args.slice(0, 7)).toEqual(["load-buffer", "-b", "b", "-", ";", "if-shell", "-F"]);
    expect(options).toMatchObject({ input: buffer.text });
    expect(args.join(" ")).not.toContain("# it");
  });

  it("knows no refusal once a command that types has begun", async () => {
    const answering = (begun: boolean) => {
      const run = async (args: readonly string[]) => {
        const mark = /^list-panes .* -F ([0-9a-f]{16}) ; /u.exec(args[5]!)![1]!;
        const stdout = `from a hook\n${begun ? `${mark}\nmeta\n` : ""}`;
        throw Object.assign(failure("can't find pane: %1\n"), { stdout });
      };
      return createPaneTmux({ run, server, session: () => session });
    };
    const typing = { ...command, ordered: true, types: true };
    expect(await reasonOf(answering(false).run(typing))).toBe("not-delivered");
    const error = await answering(true)
      .run(typing)
      .catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(PaneCommandRefused);
    expect(error).toMatchObject({ stdout: "meta\n" });
  });

  it.each([
    ["gone", "not-delivered"],
    ["dead", "pane-dead"],
    ["pane_in_mode", "pane_in_mode"],
    ["pane_input_off", "pane_input_off"],
  ])("refuses to type into a pane that is %s", async (state, reason) => {
    const { run, tmux } = rig((refusal) => `${refusal} 10 20 $1 30 ${state} `);
    expect(await reasonOf(tmux.run({ ...command, ordered: true, types: true }))).toBe(reason);
    expect(run).toHaveBeenCalledOnce();
  });

  it("does not start a command after its stop", async () => {
    const { run, tmux } = rig(() => "");
    const signal = AbortSignal.abort();
    expect(await reasonOf(tmux.run({ ...command, ordered: true, signal }))).toBe("not-delivered");
    expect(run).not.toHaveBeenCalled();
  });
});
