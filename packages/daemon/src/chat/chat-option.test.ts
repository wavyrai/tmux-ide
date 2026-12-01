import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { ChatId } from "./chat-model.ts";
import { newChatId } from "./chat-session.ts";
import {
  CHAT_PANE_OPTION,
  chatOption,
  formatChatOption,
  parseChatStamp,
  type ChatPaneStamp,
} from "./chat-option.ts";

const CHAT = "chat_AbCdEf012_-9" as ChatId;
const stamp = (pid: number): ChatPaneStamp => ({
  version: 1,
  pid,
  chatId: CHAT,
  harness: "claude-code",
});
const alive = () => true;

describe("chat pane option", () => {
  it("is named @tmux_ide_chat", () => {
    expect(CHAT_PANE_OPTION).toBe("@tmux_ide_chat");
  });

  it("formats exactly version, pid, chatId and harness, and parses it back", () => {
    const value = formatChatOption(stamp(4242));
    expect(JSON.parse(value)).toEqual({
      version: 1,
      pid: 4242,
      chatId: CHAT,
      harness: "claude-code",
    });
    expect(parseChatStamp(value)).toEqual(stamp(4242));
    const extra = { ...stamp(4242), path: "/tmp/x" } as ChatPaneStamp;
    expect(Object.keys(JSON.parse(formatChatOption(extra))).sort()).toEqual([
      "chatId",
      "harness",
      "pid",
      "version",
    ]);
  });

  it("accepts every id newChatId makes", () => {
    for (let i = 0; i < 200; i += 1) {
      const chatId = newChatId();
      expect(parseChatStamp(formatChatOption({ ...stamp(7), chatId }))?.chatId).toBe(chatId);
    }
  });

  it("refuses a malformed stamp", () => {
    const good = { version: 1, pid: 42, chatId: CHAT, harness: "custom" };
    expect(parseChatStamp(JSON.stringify(good))).not.toBeNull();
    const bad: unknown[] = [
      { ...good, version: 2 },
      { ...good, version: "1" },
      { ...good, pid: 0 },
      { ...good, pid: -3 },
      { ...good, pid: 1.5 },
      { ...good, pid: "42" },
      { ...good, pid: 2 ** 53 },
      { ...good, chatId: "chat_short" },
      { ...good, chatId: "chat_AbCdEf012_-9x" },
      { ...good, chatId: "chax_AbCdEf012_-9" },
      { ...good, chatId: "chat_AbCdEf012_/9" },
      { ...good, chatId: `${CHAT}\n` },
      { ...good, harness: "codex" },
      { ...good, harness: "" },
      { ...good, extra: true },
      { version: 1, pid: 42, chatId: CHAT },
      [good],
      null,
      42,
    ];
    for (const value of bad) expect(parseChatStamp(JSON.stringify(value))).toBeNull();
    expect(parseChatStamp("")).toBeNull();
    expect(parseChatStamp("{not json")).toBeNull();
    const padded = JSON.stringify(good).replace("{", `{${" ".repeat(2000)}`);
    expect(JSON.parse(padded)).toEqual(good);
    expect(parseChatStamp(padded)).toBeNull();
  });

  it("accepts a stamp whose pid is the pane's live process", () => {
    expect(chatOption(formatChatOption(stamp(4242)), "4242", alive)).toEqual(stamp(4242));
  });

  it("refuses a stale stamp: a pid that is not the pane's process", () => {
    const value = formatChatOption(stamp(4242));
    expect(chatOption(value, "4243", alive)).toBeNull();
    expect(chatOption(value, "", alive)).toBeNull();
    expect(chatOption(value, "04242", alive)).toBeNull();
    expect(chatOption(value, "4242 ", alive)).toBeNull();
  });

  it("refuses a stale stamp: the pane's pid is dead", () => {
    const value = formatChatOption(stamp(4242));
    const checked: number[] = [];
    expect(
      chatOption(value, "4242", (pid) => {
        checked.push(pid);
        return false;
      }),
    ).toBeNull();
    expect(checked).toEqual([4242]);
  });

  it("checks liveness with the real process table by default", () => {
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(chatOption(formatChatOption(stamp(process.pid)), String(process.pid))).toEqual(
      stamp(process.pid),
    );
    expect(chatOption(formatChatOption(stamp(exited)), String(exited))).toBeNull();
  });

  it("refuses garbage before it checks the pid", () => {
    expect(chatOption("{}", "4242", alive)).toBeNull();
    expect(chatOption("", "4242", alive)).toBeNull();
  });
});
