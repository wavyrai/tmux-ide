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
//   lateperm    waits for session/cancel, then asks for a permission
//   rejectboth  asks for a permission offering allow, reject_always, reject_once
//   allowonly   asks for a permission offering only allow options
//   flood       writes 2 MiB of JSON with no newline
//   signedout   refuses the turn with ACP's authRequired error (-32000)
//   refuse      refuses the turn with an internal error (-32603)
//   (other)     echoes the prompt text
// FAKE_ACP_LOG: append every message received as one JSON line, and a
// {"sent":"prompt-result"} line just before each turn's result goes out.
// FAKE_ACP_GRANDCHILD_PID_FILE: start a long-lived grandchild in the agent's
// process group and write its pid there.
// FAKE_ACP_TRAP: the agent and its grandchild ignore SIGTERM and stdin EOF; the
// agent logs {"gotTerm":true} when SIGTERM arrives.
// FAKE_ACP_BAD_INIT: answer initialize with a result that is not ACP.
// FAKE_ACP_NEW_SESSION_ERROR: refuse session/new with this text as the error's details.
// FAKE_ACP_LOAD_SESSION: advertise loadSession and answer session/load for
// "fake-session-1", first replaying the history as session/update
// notifications ("replayed history") as a real agent does.
// The agent logs {"envKeys":[...]} at start, so tests can see its environment.
// FAKE_ACP_REGISTRY: append the agent's pid and the grandchild's pid, so the
// tests' reaper can kill them whatever state a test leaves them in.
// Watchdog: the agent exits within 100 ms of its parent (the test runner)
// going away. The grandchild exits within 100 ms of the test runner going away,
// and 10 s after the agent is gone (longer than any cleanup test waits, so a
// test can still see whether the daemon killed it). Each lives 120 s at most.
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import process from "node:process";
import { setInterval, setTimeout } from "node:timers";

const log = process.env.FAKE_ACP_LOG;
const sessionId = "fake-session-1";
let nextId = 1000;
const waiting = new Map();
let cancelRequested = false;
let onCancel = null;
const trap = Boolean(process.env.FAKE_ACP_TRAP);

const registry = process.env.FAKE_ACP_REGISTRY;
const register = (pid) => {
  if (registry) appendFileSync(registry, `${pid}\n`);
};
register(process.pid);
const LIFETIME_CAP_MS = 120_000;
const runner = process.ppid;
setInterval(() => {
  if (process.ppid !== runner) process.exit(0);
}, 100).unref();
setTimeout(() => process.exit(0), LIFETIME_CAP_MS).unref();

if (log) appendFileSync(log, `${JSON.stringify({ envKeys: Object.keys(process.env).sort() })}\n`);
if (trap) {
  process.on("SIGTERM", () => {
    if (log) appendFileSync(log, `${JSON.stringify({ gotTerm: true })}\n`);
  });
}

if (process.env.FAKE_ACP_GRANDCHILD_PID_FILE) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      "/* fake-acp-grandchild */" +
        `${trap ? " process.on('SIGTERM', () => {});" : ""}` +
        ` const runner = ${runner}; const parent = process.ppid; let orphaned = false;` +
        " const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };" +
        " setInterval(() => {" +
        "   if (!alive(runner)) process.exit(0);" +
        "   if (process.ppid !== parent && !orphaned) { orphaned = true; setTimeout(() => process.exit(0), 10000); }" +
        " }, 100);" +
        ` setTimeout(() => process.exit(0), ${LIFETIME_CAP_MS});`,
    ],
    {
      stdio: "ignore",
    },
  );
  register(child.pid);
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
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      content: [{ type: "diff", path: "/work/src/b.ts", oldText: null, newText: "export {};\n" }],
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
  if (word === "lateperm") {
    if (!cancelRequested) await new Promise((resolve) => (onCancel = resolve));
    const response = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "call-late", title: "Late", kind: "execute" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    if (log) appendFileSync(log, `${JSON.stringify({ latePermAnswer: response?.result })}\n`);
    return "cancelled";
  }
  if (word === "rejectboth" || word === "allowonly") {
    const options =
      word === "rejectboth"
        ? [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ]
        : [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          ];
    await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "call-3", title: "Run it", kind: "execute" },
      options,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return cancelRequested ? "cancelled" : "end_turn";
  }
  if (word === "flood") {
    process.stdout.write(
      `{"jsonrpc":"2.0","method":"session/update","params":"${"x".repeat(2 * 1024 * 1024)}`,
    );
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
      result: process.env.FAKE_ACP_BAD_INIT
        ? { nope: true }
        : {
            protocolVersion: 1,
            agentCapabilities: { loadSession: Boolean(process.env.FAKE_ACP_LOAD_SESSION) },
            authMethods: [],
          },
    });
    return;
  }
  if (message.method === "session/new") {
    if (process.env.FAKE_ACP_NEW_SESSION_ERROR) {
      send({
        id: message.id,
        error: {
          code: -32603,
          message: "Internal error",
          data: { details: process.env.FAKE_ACP_NEW_SESSION_ERROR },
        },
      });
      return;
    }
    send({ id: message.id, result: { sessionId } });
    return;
  }
  if (message.method === "session/load" && process.env.FAKE_ACP_LOAD_SESSION) {
    if (message.params?.sessionId !== sessionId) {
      send({ id: message.id, error: { code: -32002, message: "Unknown session" } });
      return;
    }
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old" } });
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "replayed history" },
    });
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === "session/prompt") {
    const text = message.params.prompt
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text.split(" ")[0] === "signedout") {
      send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    if (text.split(" ")[0] === "refuse") {
      send({ id: message.id, error: { code: -32603, message: "Internal error" } });
      return;
    }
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
process.stdin.on("end", () => {
  if (!trap) process.exit(0);
});
