import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { conversation } from "../src/conversation.ts";

function fixture() {
  const entries = new Map<string, unknown>();
  let leaf: string | null = null;
  const events = new EventEmitter();
  const ctx = { sessionManager: {
    getLeafEntry: () => leaf && entries.get(leaf),
    getEntry: (id: string) => entries.get(id),
  } } as ExtensionContext;
  const snapshot = conversation(events as unknown as ExtensionAPI, () => {});
  return {
    add(message: unknown, parentId = leaf) {
      const id = String(entries.size);
      entries.set(id, { id, type: "message", message, parentId });
      leaf = id;
      return id;
    },
    emit: (name: string, event = {}) => events.emit(name, event, ctx),
    read: () => snapshot(ctx),
  };
}

test("active path and streamed text exclude non-chat content and keep distinct identical messages", () => {
  const f = fixture();
  const text = { type: "text", text: "same", textSignature: "private" };
  const root = f.add({ role: "user", content: [text, { type: "image", data: "private" }] });
  f.add({ role: "assistant", content: [{ type: "text", text: "old branch" }] });
  f.emit("tool_execution_start", { toolCallId: "1", toolName: "bash", args: "private" });
  assert.equal(f.read().tools[0].status, "Running");
  f.emit("tool_execution_end", { toolCallId: "1", toolName: "bash", result: "private", isError: true });
  assert.deepEqual(f.read().tools, [{ name: "bash", status: "Failed" }]);
  f.add({ role: "user", content: "same" }, root);
  f.emit("session_tree");
  for (const role of ["system", "toolResult", "custom", "bashExecution"]) f.add({ role, content: "private" });
  const message = { role: "assistant", content: [
    { type: "thinking", thinking: "private" }, text, { type: "toolCall", arguments: "private" },
  ] };
  f.emit("message_update", { message });
  const live = f.read();
  assert.deepEqual(live, { tools: [], waiting: false, truncated: false, messages: [
    { role: "user", text: "same" }, { role: "user", text: "same" }, { role: "assistant", text: "same" },
  ] });
  f.emit("message_end", { message });
  f.add(message);
  assert.deepEqual(f.read(), live);
});

test("oversized text and tool names stay bounded and preserve the latest reply", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.add({ role: "user", content: String(i) });
  assert.equal(f.read().messages.length, 24);
  for (let i = 0; i < 20; i++) f.emit("tool_execution_start", { toolCallId: String(i), toolName: "\0".repeat(200) });
  for (const value of ["a", "界", "🦊", "\0", "\n"]) {
    f.emit("message_update", { message: { role: "assistant", content: [{ type: "text", text: value.repeat(100000) + "end" }] } });
    const result = f.read();
    assert(result.truncated);
    assert.equal(result.tools.length, 8);
    assert.equal(result.messages.length, 1);
    assert(result.messages[0].text.endsWith("end"));
    assert(Buffer.byteLength(JSON.stringify(result)) <= 15000);
  }
});
