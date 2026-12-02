import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChatSession, type ChatSession } from "./chat-session.js";

/**
 * S6 (#896): while two permissions wait, a chat's pane shows the oldest
 * one's title. The shared fake agent asks one permission per turn, so this
 * agent, inline, asks two at once and ends the turn once both are answered.
 */
const TWO_PERMISSIONS_AGENT = `
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let prompt = null;
let answered = 0;
setTimeout(() => process.exit(0), 30000).unref();
process.stdin.on("end", () => process.exit(0));
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    else if (m.method === "session/new") send({ id: m.id, result: { sessionId: "s-1" } });
    else if (m.method === "session/prompt") {
      prompt = m.id;
      for (const [id, title] of [[1000, "First"], [1001, "Second"]]) {
        send({ id, method: "session/request_permission", params: { sessionId: "s-1",
          toolCall: { toolCallId: "call-" + id, title, kind: "execute" },
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }] } });
      }
    } else if (m.id !== undefined && m.method === undefined && ++answered === 2) {
      send({ id: prompt, result: { stopReason: "end_turn" } });
    }
  }
});
`;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startChat(): Promise<ChatSession> {
  const dir = mkdtempSync(join(tmpdir(), "chat-896-"));
  const session = createChatSession({
    harness: "custom",
    cwd: dir,
    root: join(dir, "chats"),
    launch: { command: process.execPath, args: ["-e", TWO_PERMISSIONS_AGENT], env: process.env },
    timings: { closeGraceMs: 200, termGraceMs: 200 },
  });
  cleanups.push(async () => {
    await Promise.race([session.forceStop(), new Promise((resolve) => setTimeout(resolve, 2000))]);
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await session.start();
  if (!started.ok) throw new Error(started.reason);
  return session;
}

describe("the waiting permission a chat's stamp names", () => {
  it("is the oldest one still waiting", async () => {
    const session = await startChat();
    expect(session.pendingPermissionTitle()).toBeNull();
    await session.prompt({ viewer: "lane:app", text: "two please" });
    await waitFor(
      () => session.snapshot().items.filter((item) => item.type === "permission").length === 2,
      "both permissions",
    );
    expect(session.pendingPermissionTitle()).toBe("First");
    const [first, second] = session
      .snapshot()
      .items.flatMap((item) => (item.type === "permission" ? [item.key] : []));
    session.answer({ viewer: "lane:app", key: first!, optionId: "allow" });
    expect(session.pendingPermissionTitle()).toBe("Second");
    session.answer({ viewer: "lane:app", key: second!, optionId: "allow" });
    expect(session.pendingPermissionTitle()).toBeNull();
    await session.settled();
    expect(session.status().phase).toBe("idle");
  });
});
