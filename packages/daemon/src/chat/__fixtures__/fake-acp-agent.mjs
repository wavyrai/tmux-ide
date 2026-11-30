#!/usr/bin/env node
// A scripted ACP agent for the chat service tests. It speaks newline JSON-RPC
// on stdio. The first word of each prompt picks the script:
//   stream      a thought chunk, then three text chunks, then end_turn
//   diff        a tool call with a diff, then an update without one
//   permission  a permission request; reports the answer it got
//   hang        waits for session/cancel, then ends with "cancelled" 200 ms later
//   stubborn    ignores session/cancel and never ends the turn
//   title       sends session_info_update with a title
//   exit        exits with code 3 in the middle of the turn
//   (other)     echoes the prompt text
// FAKE_ACP_LOG: append every message received as one JSON line, and a
// {"sent":"prompt-result"} line just before each turn's result goes out.
// FAKE_ACP_GRANDCHILD_PID_FILE: start a long-lived grandchild in the agent's
// process group and write its pid there.
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import process from "node:process";
import { setTimeout } from "node:timers";

const log = process.env.FAKE_ACP_LOG;
const sessionId = "fake-session-1";
let nextId = 1000;
const waiting = new Map();
let cancelRequested = false;
let onCancel = null;

if (process.env.FAKE_ACP_GRANDCHILD_PID_FILE) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  writeFileSync(process.env.FAKE_ACP_GRANDCHILD_PID_FILE, String(child.pid));
}

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
const request = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

async function runTurn(text) {
  cancelRequested = false;
  const word = text.split(/\s+/)[0];
  if (word === "stream") {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    for (const part of ["Hel", "lo ", "world"]) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    }
    return "end_turn";
  }
  if (word === "diff") {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Edit src/a.ts",
      kind: "edit",
      status: "in_progress",
      rawInput: { path: "/work/src/a.ts" },
      content: [
        {
          type: "diff",
          path: "/work/src/a.ts",
          oldText: "const a = 1;\n",
          newText: "const a = 2;\n",
        },
      ],
    });
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "Applied 1 edit" } }],
    });
    return "end_turn";
  }
  if (word === "permission") {
    const response = await request("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "call-2",
        title: "Run rm -rf build",
        kind: "execute",
        rawInput: { command: "rm -rf build" },
      },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = response?.result?.outcome;
    const said =
      outcome?.outcome === "selected" ? `selected:${outcome.optionId}` : `${outcome?.outcome}`;
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `answer ${said}` },
    });
    // A cancel sent right after the answer may still be in the pipe; read it first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (cancelRequested) return "cancelled";
    return "end_turn";
  }
  if (word === "hang") {
    if (!cancelRequested) await new Promise((resolve) => (onCancel = resolve));
    await new Promise((resolve) => setTimeout(resolve, 200));
    return "cancelled";
  }
  if (word === "stubborn") {
    await new Promise(() => {});
  }
  if (word === "title") {
    update({ sessionUpdate: "session_info_update", title: "Agent title" });
    return "end_turn";
  }
  if (word === "exit") {
    process.stderr.write("fatal: fake agent crashed\n");
    process.exit(3);
  }
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `echo: ${text}` },
  });
  return "end_turn";
}

async function handle(message) {
  if (log) appendFileSync(log, `${JSON.stringify(message)}\n`);
  if (message.id !== undefined && message.method === undefined) {
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    resolve?.(message);
    return;
  }
  if (message.method === "session/cancel") {
    cancelRequested = true;
    onCancel?.();
    onCancel = null;
    return;
  }
  if (message.method === "initialize") {
    send({
      id: message.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] },
    });
    return;
  }
  if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId } });
    return;
  }
  if (message.method === "session/prompt") {
    const text = message.params.prompt
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    const stopReason = await runTurn(text);
    if (log)
      appendFileSync(
        log,
        `${JSON.stringify({ sent: "prompt-result", id: message.id, stopReason })}\n`,
      );
    send({ id: message.id, result: { stopReason } });
    return;
  }
  if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) void handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
