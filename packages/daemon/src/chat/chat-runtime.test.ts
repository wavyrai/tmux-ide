import { describe, expect, it } from "vitest";
import type { ChatId } from "./chat-model.js";
import { isPlaceholderFor } from "./chat-runtime.js";

const CHAT = "chat_AbCdEf012_-9" as ChatId;
const CLI = ["/usr/local/bin/node", "/opt/tmux-ide/2.9.30/bin/cli.js"];

describe("isPlaceholderFor", () => {
  it("accepts the placeholder argv for this chat, from this or another install of the CLI", () => {
    expect(isPlaceholderFor(`${CLI.join(" ")} chat ${CHAT}`, CLI, CHAT)).toBe(true);
    expect(
      isPlaceholderFor(`/usr/bin/node /opt/tmux-ide/2.9.29/bin/cli.js chat ${CHAT}`, CLI, CHAT),
    ).toBe(true);
  });

  it("refuses a shell, another chat, another program and no command line", () => {
    expect(isPlaceholderFor("sleep 600", CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor("/bin/zsh -l", CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor(`${CLI.join(" ")} chat chat_ZyXwVu987_-1`, CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor(`/usr/bin/node /tmp/other.js chat ${CHAT}`, CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor(`sh -c "echo" chat ${CHAT}`, CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor(null, CLI, CHAT)).toBe(false);
    expect(isPlaceholderFor(`${CLI.join(" ")} chat ${CHAT}`, [], CHAT)).toBe(false);
  });
});
