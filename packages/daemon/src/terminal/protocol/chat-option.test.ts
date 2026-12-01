import { describe, expect, it } from "vitest";
import { ChatIdSchemaZ } from "@tmux-ide/contracts";
import { CHAT_OPTION_MAX_LENGTH, formatChatOption, parseChatOption } from "./chat-option.ts";

const alive = (pid: number) => pid === 4242;
const pane = "4242";
const raw = (value: unknown) => JSON.stringify(value);
const good = { version: 1, pid: 4242, chatId: "chat_k3J9-x_2", harness: "claude-code" };

describe("chat pane option", () => {
  it("gives the badge of a live chat pane", () => {
    expect(parseChatOption(raw(good), pane, alive)).toEqual({
      chatId: "chat_k3J9-x_2",
      harness: "claude-code",
    });
    expect(parseChatOption(raw({ ...good, harness: "custom" }), pane, alive)).toEqual({
      chatId: "chat_k3J9-x_2",
      harness: "custom",
    });
  });

  it("refuses wrong keys, extra keys and another version", () => {
    for (const value of [
      raw({ pid: 4242, chatId: good.chatId, harness: good.harness }),
      raw({ version: 1, pid: 4242, chatId: good.chatId }),
      raw({ version: 1, pid: 4242, harness: good.harness }),
      raw({ version: 1, pid: 4242, chat: good.chatId, harness: good.harness }),
      raw({ ...good, extra: true }),
      raw({ ...good, path: "/repo/notes.md" }),
      raw({ ...good, version: 2 }),
      raw({ ...good, version: "1" }),
    ])
      expect(parseChatOption(value, pane, alive), value).toBeNull();
  });

  it("refuses a pid that is not the pane's own live process", () => {
    // The option names another process than the pane's.
    expect(parseChatOption(raw({ ...good, pid: 7 }), pane, () => true)).toBeNull();
    expect(parseChatOption(raw(good), "4243", () => true)).toBeNull();
    for (const panePid of ["", "abc", "04242", "4242 ", "-4242"])
      expect(
        parseChatOption(raw(good), panePid, () => true),
        panePid,
      ).toBeNull();
    // The pane's process has exited, or the pid was never a single process.
    expect(parseChatOption(raw(good), pane, () => false)).toBeNull();
    for (const pid of [0, -1, 4242.5, "4242", 2 ** 53])
      expect(
        parseChatOption(raw({ ...good, pid }), String(pid), () => true),
        String(pid),
      ).toBeNull();
  });

  it("refuses a chat id that is not a chat id", () => {
    for (const chatId of [
      "/tmp/chat_1",
      "chat_../../etc",
      "chat_a/b",
      "chat_",
      `chat_${"a".repeat(65)}`,
      "session_abc",
      "Chat_abc",
      "chat_abc\n",
      "",
      7,
      null,
    ])
      expect(parseChatOption(raw({ ...good, chatId }), pane, alive), String(chatId)).toBeNull();
    expect(
      parseChatOption(raw({ ...good, chatId: `chat_${"a".repeat(64)}` }), pane, alive),
    ).toEqual({ chatId: `chat_${"a".repeat(64)}`, harness: "claude-code" });
  });

  it("refuses a harness outside the chat contract", () => {
    for (const harness of ["codex", "Claude-Code", "", null, 1])
      expect(parseChatOption(raw({ ...good, harness }), pane, alive), String(harness)).toBeNull();
  });

  it("refuses a value that is not one JSON object, or is too long", () => {
    for (const value of ["", "not json", "{", raw(null), raw([good]), raw("chat_abc"), raw(4242)])
      expect(parseChatOption(value, pane, alive), value).toBeNull();
    // Well-formed JSON padded past the cap: only the length refuses it.
    const padded = raw(good).padEnd(CHAT_OPTION_MAX_LENGTH + 1, " ");
    expect(JSON.parse(padded)).toEqual(good);
    expect(parseChatOption(padded, pane, alive)).toBeNull();
    expect(parseChatOption(raw(good).padEnd(CHAT_OPTION_MAX_LENGTH, " "), pane, alive)).toEqual({
      chatId: good.chatId,
      harness: "claude-code",
    });
  });

  it("formats an option that parses back to the same badge", () => {
    const chatId = ChatIdSchemaZ.parse("chat_round_trip");
    for (const harness of ["claude-code", "custom"] as const) {
      const value = formatChatOption({ pid: 4242, chatId, harness });
      expect(JSON.parse(value)).toEqual({ version: 1, pid: 4242, chatId, harness });
      expect(parseChatOption(value, pane, alive)).toEqual({ chatId, harness });
      expect(parseChatOption(value, "4243", () => true)).toBeNull();
    }
  });

  it("checks the pid of the pane's process by default", () => {
    const value = formatChatOption({
      pid: process.pid,
      chatId: ChatIdSchemaZ.parse("chat_self"),
      harness: "custom",
    });
    expect(parseChatOption(value, String(process.pid))).toEqual({
      chatId: "chat_self",
      harness: "custom",
    });
    const dead = 2 ** 31 - 2;
    expect(
      parseChatOption(
        formatChatOption({ pid: dead, chatId: ChatIdSchemaZ.parse("chat_x"), harness: "custom" }),
        String(dead),
      ),
    ).toBeNull();
  });
});
