import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatId } from "@tmux-ide/contracts";
import { bindChatPane, unbindChatPane } from "./chat-option.ts";

import {
  SESSION_PANE_DESCRIPTOR_FORMAT,
  SessionDescriptorDiscovery,
  decodeTmuxArgument,
  parseSessionPaneDescriptors,
  sameSessionPaneInventory,
} from "./session-descriptor-discovery.ts";

function line(runtimePaneId: string, cwd = "/repo", title = "Shell"): string {
  return `${runtimePaneId}\tpane-one\tshell\tshell\tzsh\t${cwd}\t0\tmain\t@1\t${title}\t$1\t0\tShell\tmission-one\t1\t1\twindow-one\tzz-sim\t1\t1\t`;
}

function controlModeBytes(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("SessionDescriptorDiscovery", () => {
  it("uses qa encoding and decodes tabs, newlines, spaces, and backslashes", () => {
    expect(SESSION_PANE_DESCRIPTOR_FORMAT).toContain("#{qa:pane_current_path}");
    expect(decodeTmuxArgument("/repo/a\\tb\\nline\\\\tail\\ path")).toBe(
      "/repo/a\tb\nline\\tail path",
    );
    expect(decodeTmuxArgument('"bad stamp\\tvalue"')).toBe("bad stamp\tvalue");
  });

  /*
   * Bug this catches: tmux's qa escaping is utf8_stravis(VIS_CSTYLE), which
   * emits \a \b \f \v as well as \t \r \n. Those four fell through to the
   * literal-escape branch, so a control byte in a path or title came back as
   * the letter that spelled it.
   */
  it("decodes every C-style escape tmux emits", () => {
    // Ground truth captured from tmux 3.8: set-option @probe $'a\ab\bc\vd\fe'
    // then display-message -p '#{qa:@probe}' prints "a\\ab\\bc\\vd\\fe".
    expect(decodeTmuxArgument("a\\ab\\bc\\vd\\fe")).toBe("a\x07b\x08c\x0bd\x0ce");
    expect(decodeTmuxArgument("x\\ay")).toBe("x\x07y");
    expect(decodeTmuxArgument("x\\by")).toBe("x\x08y");
    expect(decodeTmuxArgument("x\\vy")).toBe("x\x0by");
    expect(decodeTmuxArgument("x\\fy")).toBe("x\x0cy");
    // The same byte as an octal escape must agree with the C-style spelling.
    expect(decodeTmuxArgument("x\\007y")).toBe(decodeTmuxArgument("x\\ay"));
  });

  it("recovers UTF-8 cwd and title values from tmux control-feed latin1 byte strings", () => {
    const cwd = "/repo/café 😀";
    const title = "Review café 😀";
    const replyLine = controlModeBytes(
      `%21\t"pane-one"\t"lead"\t"agent"\t"codex"\t"${cwd}"\t0\t"mission"\t@1\t"${title}"\t$1\t0\t"Agent"\t"mission-one"\t1\t1\t"window-one"\t"zz-sim"\t1\t1\t`,
    );

    expect(parseSessionPaneDescriptors([replyLine])).toEqual([
      expect.objectContaining({
        runtimePaneId: "%21",
        cwd,
        title,
      }),
    ]);
  });

  it("applies the native inventory value and reply bounds", () => {
    // An overlong title (stock tmux titles panes with kitty graphics APCs) is
    // ignored; the pane itself stays in the inventory.
    expect(parseSessionPaneDescriptors([line("%1", "/repo", "x".repeat(1_025))])).toEqual([
      expect.objectContaining({ runtimePaneId: "%1", title: null }),
    ]);
    expect(parseSessionPaneDescriptors([line("%1", "/x".repeat(2_049))])).toEqual([]);
    expect(parseSessionPaneDescriptors(Array.from({ length: 4_097 }, () => line("%1")))).toEqual(
      [],
    );
    const noncanonical = line("%1").split("\t");
    noncanonical[11] = "1e2";
    expect(parseSessionPaneDescriptors([noncanonical.join("\t")])).toEqual([]);
    expect(parseSessionPaneDescriptors([line("%01")])).toEqual([]);
  });

  it("rejects malformed UTF-8 safely and exposes a discovery diagnostic", async () => {
    const malformed = Buffer.concat([
      Buffer.from("%7\tpane-one\tshell\tshell\tzsh\t/repo/", "ascii"),
      Buffer.from([0xff]),
      Buffer.from(
        "\t0\tmain\t@1\tShell\t$1\t0\tShell\tmission-one\t1\t1\twindow-one\tzz-sim\t1\t1\t",
        "ascii",
      ),
    ]).toString("latin1");
    const statuses: unknown[] = [];
    const discovery = new SessionDescriptorDiscovery({
      query: () => Promise.resolve([malformed]),
      onDescriptors: () => {},
      onStatus: (status) => statuses.push(status),
      maxAttempts: 1,
    });

    expect(() => parseSessionPaneDescriptors([malformed])).not.toThrow();
    expect(parseSessionPaneDescriptors([malformed])).toEqual([]);
    discovery.discover(new Set(["%7"]));
    await flushPromises();
    expect(statuses.at(-1)).toMatchObject({
      status: "failed",
      degraded: true,
      attempt: 1,
      message: expect.stringContaining("malformed UTF-8 record was omitted"),
    });
  });

  it("publishes healthy descriptors from a mixed reply and reports partial degradation", async () => {
    const malformed = Buffer.concat([
      Buffer.from("%8\tpane-two\tshell\tshell\tzsh\t/repo/", "ascii"),
      Buffer.from([0xff]),
      Buffer.from(
        "\t0\tmain\t@1\tBroken\t$1\t0\tShell\tmission-one\t1\t1\twindow-one\tzz-sim\t1\t1\t",
        "ascii",
      ),
    ]).toString("latin1");
    const statuses: unknown[] = [];
    const discoveries: unknown[] = [];
    const scheduled: unknown[] = [];
    const discovery = new SessionDescriptorDiscovery({
      query: () =>
        Promise.resolve([controlModeBytes(line("%7", "/repo/café", "Healthy 😀")), malformed]),
      onDescriptors: (descriptors) => discoveries.push(descriptors),
      onStatus: (status) => statuses.push(status),
      schedule: (callback, delayMs) => {
        scheduled.push({ callback, delayMs });
        return () => {};
      },
    });

    discovery.discover(new Set(["%7", "%8"]));
    await flushPromises();

    expect(discoveries).toEqual([
      [expect.objectContaining({ runtimePaneId: "%7", cwd: "/repo/café", title: "Healthy 😀" })],
    ]);
    expect(statuses.at(-1)).toMatchObject({
      status: "partial",
      degraded: true,
      attempt: 1,
      retryInMs: null,
      message: expect.stringContaining("published 1 of 2 live panes"),
    });
    expect(scheduled).toEqual([]);
  });

  it("retries with bounded backoff and clears the diagnostic after success", async () => {
    let queryCount = 0;
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
    const statuses: unknown[] = [];
    const discoveries: unknown[] = [];
    const discovery = new SessionDescriptorDiscovery({
      query: () => {
        queryCount += 1;
        return queryCount === 1
          ? Promise.reject(new Error("temporary failure"))
          : Promise.resolve([line("%7", "/repo/apps\\ web")]);
      },
      onDescriptors: (descriptors) => discoveries.push(descriptors),
      onStatus: (status) => statuses.push(status),
      maxAttempts: 3,
      baseDelayMs: 10,
      schedule: (callback, delayMs) => {
        scheduled.push({ callback, delayMs });
        return () => {};
      },
    });

    discovery.discover(new Set(["%7"]));
    await flushPromises();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.delayMs).toBe(10);
    expect(statuses[0]).toMatchObject({ status: "retrying", attempt: 1, retryInMs: 10 });

    scheduled[0]!.callback();
    await flushPromises();
    expect(queryCount).toBe(2);
    expect(statuses.at(-1)).toBeNull();
    expect(discoveries).toEqual([
      [expect.objectContaining({ runtimePaneId: "%7", cwd: "/repo/apps web" })],
    ]);
  });

  it("drops superseded and disposed replies without retries or stale publication", async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    const third = deferred<string[]>();
    const pending = [first, second, third];
    const discoveries: string[][] = [];
    const statuses: unknown[] = [];
    const scheduled: unknown[] = [];
    const discovery = new SessionDescriptorDiscovery({
      query: () => pending.shift()!.promise,
      onDescriptors: (descriptors) =>
        discoveries.push(descriptors.map((descriptor) => descriptor.runtimePaneId)),
      onStatus: (status) => statuses.push(status),
      schedule: (callback, delayMs) => {
        scheduled.push({ callback, delayMs });
        return () => {};
      },
    });

    discovery.discover(new Set(["%1"]));
    discovery.discover(new Set(["%2"]));
    first.resolve([line("%1")]);
    second.resolve([line("%2")]);
    await flushPromises();
    expect(discoveries).toEqual([["%2"]]);

    discovery.discover(new Set(["%3"]));
    discovery.dispose();
    third.reject(new Error("late failure"));
    await flushPromises();
    expect(discoveries).toEqual([["%2"]]);
    expect(scheduled).toEqual([]);
    expect(statuses).toEqual([null]);
  });

  it("stops after the configured attempt bound and exposes terminal failure", async () => {
    const scheduled: Array<() => void> = [];
    const statuses: unknown[] = [];
    const discovery = new SessionDescriptorDiscovery({
      query: () => Promise.reject(new Error("offline")),
      onDescriptors: () => {},
      onStatus: (status) => statuses.push(status),
      maxAttempts: 3,
      baseDelayMs: 1,
      schedule: (callback) => {
        scheduled.push(callback);
        return () => {};
      },
    });

    discovery.discover(new Set(["%9"]));
    await flushPromises();
    scheduled[0]!();
    await flushPromises();
    scheduled[1]!();
    await flushPromises();
    expect(statuses.slice(0, 2)).toEqual([
      expect.objectContaining({ status: "retrying", attempt: 1, retryInMs: 1 }),
      expect.objectContaining({ status: "retrying", attempt: 2, retryInMs: 2 }),
    ]);
    expect(statuses.at(-1)).toMatchObject({ status: "failed", attempt: 3, retryInMs: null });
    expect(scheduled).toHaveLength(2);
  });
});

it("reads explicit name provenance without confusing it with a pane identity", () => {
  const result = parseSessionPaneDescriptors([`${line("%3")}\tmanual`]);
  expect(result[0]).toMatchObject({ runtimePaneId: "%3", name: "Shell", nameSource: "manual" });
  expect(parseSessionPaneDescriptors([`${line("%3")}\tuntrusted`])[0]?.nameSource).toBeNull();
});

it("carries live browser icon metadata without changing pane identity", () => {
  const icon = "ff00807f".repeat(256);
  const record = `${line("%3")}\tmanual\t${process.pid}:${icon}`;
  expect(parseSessionPaneDescriptors([record])[0]).toMatchObject({
    runtimePaneId: "%3",
    browserIcon: icon,
  });
  expect(parseSessionPaneDescriptors([`${line("%3")}\tmanual\tbad`])[0]).toMatchObject({
    runtimePaneId: "%3",
    browserIcon: null,
  });
});

it("reports a terminal browser's kind from its control option and command (#718)", () => {
  expect(
    SESSION_PANE_DESCRIPTOR_FORMAT.includes("\t#{pane_pid}\t#{qa:@tmux_ide_browser_control}\t"),
  ).toBe(true);
  const record = (command: string, control: string) => {
    const fields = line("%3").split("\t");
    fields[4] = command;
    return `${fields.join("\t")}\tmanual\t\t\t${process.pid}\t${control}`;
  };
  const kind = (command: string, control: string) =>
    parseSessionPaneDescriptors([record(command, control)])[0]?.browserKind;
  // The native browser publishes its endpoint; tmux `qa` escapes it as one argument.
  const endpoint = (pid: number) => {
    const json = JSON.stringify({
      version: 1,
      pid,
      instance: "00000000-0000-4000-8000-000000000001",
      pane: "%3",
      socket: "/tmp/browser.sock",
    });
    return `"${json.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  };
  const dead = 2 ** 31 - 2;
  // A live browser with native controls, whatever its process name.
  expect(kind("terminal-browse", endpoint(process.pid))).toBe("native");
  expect(kind("node", endpoint(process.pid))).toBe("native");
  // The native browser never clears its option: once its process is gone, the
  // pane is judged by what runs there now (remain-on-exit, respawn-pane).
  expect(kind("terminal-browse", endpoint(dead))).toBe("plain");
  expect(kind("zsh", endpoint(dead))).toBeNull();
  // A value that is not a live endpoint is not "native".
  expect(kind("terminal-browse", "1")).toBe("plain");
  expect(kind("zsh", "1")).toBeNull();
  // Malformed JSON, and pids that name no single live process (0 is the
  // caller's process group, -1 every process), are never "native".
  expect(kind("terminal-browse", "{bad")).toBe("plain");
  expect(kind("zsh", "{bad")).toBeNull();
  for (const pid of [0, -1]) {
    expect(kind("terminal-browse", endpoint(pid))).toBe("plain");
    expect(kind("zsh", endpoint(pid))).toBeNull();
  }
  // tmux reports the process name cut to 15 characters on macOS.
  expect(kind("terminal-browse", "")).toBe("plain");
  expect(kind("terminal-browser", "")).toBe("plain");
  expect(kind("zsh", "")).toBeNull();
  expect(kind("terminal-browsers", "")).toBeNull();
  // An older reply without the field: no kind, the pane is kept.
  expect(
    parseSessionPaneDescriptors([`${line("%3")}\tmanual\t\t\t${process.pid}`])[0],
  ).toMatchObject({
    runtimePaneId: "%3",
    browserKind: null,
  });
});

it("carries a live reader's file name and path, and drops a dead or malformed one", () => {
  const option = JSON.stringify({ version: 1, pid: process.pid, path: "/repo/docs/notes.md" });
  // tmux `qa` escapes the option as one argument.
  const quoted = `"${option.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  expect(SESSION_PANE_DESCRIPTOR_FORMAT.includes("\t#{qa:@tmux_ide_reader}\t#{pane_pid}\t")).toBe(
    true,
  );
  const record = (raw: string, panePid: string | number = process.pid) =>
    `${line("%3")}\tmanual\t\t${raw}\t${panePid}`;
  expect(parseSessionPaneDescriptors([record(quoted)])[0]).toMatchObject({
    runtimePaneId: "%3",
    reader: { name: "notes.md", path: "/repo/docs/notes.md", pid: process.pid },
  });
  const dead = JSON.stringify({ version: 1, pid: 2 ** 31 - 2, path: "/repo/notes.md" });
  for (const raw of ["", "bad", dead])
    expect(parseSessionPaneDescriptors([record(raw, 2 ** 31 - 2)])[0]).toMatchObject({
      runtimePaneId: "%3",
      reader: null,
    });
});

it("drops a reader option that another process set on the pane (#353 round 2)", () => {
  const option = JSON.stringify({ version: 1, pid: process.pid, path: "/repo/docs/notes.md" });
  const quoted = `"${option.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  for (const panePid of [process.pid + 1, "", "abc"])
    expect(
      parseSessionPaneDescriptors([`${line("%3")}\tmanual\t\t${quoted}\t${panePid}`])[0],
    ).toMatchObject({ runtimePaneId: "%3", reader: null });
});

it("drops a reader whose file name has a C1 control character, keeping the pane", () => {
  const option = JSON.stringify({ version: 1, pid: process.pid, path: "/repo/no\u0085tes.md" });
  const quoted = `"${option.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  expect(
    // Control mode delivers UTF-8 bytes; the C1 character is two of them.
    parseSessionPaneDescriptors([
      controlModeBytes(`${line("%3")}\tmanual\t\t${quoted}\t${process.pid}`),
    ])[0],
  ).toMatchObject({ runtimePaneId: "%3", reader: null });
});

describe("chat panes (#892)", () => {
  beforeEach(() => bindChatPane("chat_abc" as ChatId, process.pid));
  afterEach(() => unbindChatPane("chat_abc" as ChatId));
  const option = (pid: number = process.pid, harness = "claude-code") =>
    JSON.stringify({ version: 1, pid, chatId: "chat_abc", harness });
  // tmux `qa` escapes the option as one argument.
  const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const record = (chat: string, panePid: number = process.pid) =>
    `${line("%3")}\tmanual\t\t\t${panePid}\t\t0\t${chat}`;

  it("reads @tmux_ide_chat as the last field, after the pane pid it is tied to", () => {
    expect(
      SESSION_PANE_DESCRIPTOR_FORMAT.endsWith("\t#{pane_floating_flag}\t#{qa:@tmux_ide_chat}"),
    ).toBe(true);
    expect(SESSION_PANE_DESCRIPTOR_FORMAT.split("\t")).toHaveLength(28);
  });

  it("gives a live chat pane its badge", () => {
    expect(parseSessionPaneDescriptors([record(quoted(option()))])[0]).toMatchObject({
      runtimePaneId: "%3",
      floating: false,
      chat: { chatId: "chat_abc", harness: "claude-code" },
    });
    expect(
      parseSessionPaneDescriptors([record(quoted(option(process.pid, "custom")))])[0]?.chat,
    ).toEqual({ chatId: "chat_abc", harness: "custom" });
  });

  it("ties the option to the record's own pane pid, not to the pid the option names", () => {
    const foreign = process.ppid;
    bindChatPane("chat_foreign" as ChatId, foreign);
    try {
      const copied = quoted(
        JSON.stringify({ version: 1, pid: foreign, chatId: "chat_foreign", harness: "custom" }),
      );
      expect(parseSessionPaneDescriptors([record(copied, process.pid)])[0]?.chat).toBeNull();
      expect(parseSessionPaneDescriptors([record(copied, foreign)])[0]?.chat).toEqual({
        chatId: "chat_foreign",
        harness: "custom",
      });
    } finally {
      unbindChatPane("chat_foreign" as ChatId);
    }
  });

  it("gives no badge to a pane that stamps itself with a chat this daemon did not bind to it", () => {
    const self = (chatId: string) =>
      quoted(JSON.stringify({ version: 1, pid: process.pid, chatId, harness: "claude-code" }));
    // Its own live pid, but a chat id the daemon never bound.
    expect(parseSessionPaneDescriptors([record(self("chat_madeup"))])[0]?.chat).toBeNull();
    // A bound chat, but bound to another pid than this pane's process.
    bindChatPane("chat_abc" as ChatId, process.ppid);
    expect(parseSessionPaneDescriptors([record(quoted(option()))])[0]?.chat).toBeNull();
  });

  it("gives no badge for an option another process set, a dead one or a malformed one", () => {
    const dead = 2 ** 31 - 2;
    for (const [chat, panePid] of [
      [quoted(option()), process.pid + 1],
      [quoted(option(dead)), dead],
      [quoted(option(process.pid, "codex")), process.pid],
      ["bad", process.pid],
      ["", process.pid],
    ] as const)
      expect(parseSessionPaneDescriptors([record(chat, panePid)])[0]).toMatchObject({
        runtimePaneId: "%3",
        chat: null,
      });
  });

  it("still reads an older reply without the field, with no badge", () => {
    const older = `${line("%3")}\tmanual\t\t\t${process.pid}\t\t1`;
    expect(older.split("\t")).toHaveLength(27);
    expect(parseSessionPaneDescriptors([older])[0]).toMatchObject({
      runtimePaneId: "%3",
      floating: true,
      chat: null,
    });
  });
});

describe("sameSessionPaneInventory (#730)", () => {
  const fields = SESSION_PANE_DESCRIPTOR_FORMAT.split("\t");
  const row = (change: Record<number, string> = {}) =>
    fields.map((_, index) => change[index] ?? `v${index}`).join("\t");

  it("ignores a pane's command, title and the window name tmux derives from the command", () => {
    expect(fields[4]).toBe("#{qa:pane_current_command}");
    expect(fields[7]).toBe("#{qa:window_name}");
    expect(fields[9]).toBe("#{qa:pane_title}");
    expect(
      sameSessionPaneInventory(
        [row({ 4: "zsh", 7: "zsh", 9: "~/repo" }), row()],
        [row({ 4: "seq", 7: "seq", 9: "seq 1 100000" }), row()],
      ),
    ).toBe(true);
  });

  it("still sees every other field change, and a changed pane count or order", () => {
    for (let index = 0; index < fields.length; index += 1) {
      if (index === 4 || index === 7 || index === 9) continue;
      expect(sameSessionPaneInventory([row()], [row({ [index]: "changed" })]), fields[index]).toBe(
        false,
      );
    }
    expect(sameSessionPaneInventory([row()], [row(), row()])).toBe(false);
    expect(
      sameSessionPaneInventory(
        [row({ 0: "%1" }), row({ 0: "%2" })],
        [row({ 0: "%2" }), row({ 0: "%1" })],
      ),
    ).toBe(false);
    expect(sameSessionPaneInventory([], [])).toBe(true);
  });
});

describe("floating panes (#882)", () => {
  it("reads tmux's floating flag, and reads a tmux without it as tiled", () => {
    expect(SESSION_PANE_DESCRIPTOR_FORMAT.includes("\t#{pane_floating_flag}\t")).toBe(true);
    // line() ends at the 21st field; fields 22 to 26 stay empty here.
    const tiled = `${line("%1")}\t\t\t\t\t\t0`;
    const floating = `${line("%2")}\t\t\t\t\t\t1`;
    const older = `${line("%3")}\t\t\t\t\t`;
    const parsed = parseSessionPaneDescriptors([tiled, floating, older]);
    expect(parsed.map((pane) => [pane.runtimePaneId, pane.floating])).toEqual([
      ["%1", false],
      ["%2", true],
      ["%3", false],
    ]);
    // One field past the last one the format has (#{qa:@tmux_ide_chat}).
    expect(parseSessionPaneDescriptors([`${line("%4")}\t\t\t\t\t\t1\t\textra`])).toEqual([]);
  });
});
