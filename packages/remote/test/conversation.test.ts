import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { conversation, type Questionnaire } from "../src/conversation.ts";

function fixture() {
  const entries = new Map<string, unknown>();
  let leaf: string | null = null;
  const events = new EventEmitter();
  const ctx = { sessionManager: {
    getLeafEntry: () => leaf && entries.get(leaf),
    getEntry: (id: string) => entries.get(id),
  } } as ExtensionContext;
  let changes = 0;
  const snapshot = conversation(events as unknown as ExtensionAPI, () => { changes++; });
  return {
    get changes() { return changes; },
    add(message: unknown, parentId = leaf) {
      const id = String(entries.size);
      entries.set(id, { id, type: "message", message, parentId });
      leaf = id;
      return id;
    },
    emit: (name: string, event = {}) => events.emit(name, event, ctx),
    read: (form?: Questionnaire) => snapshot(ctx, form),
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
  f.emit("message_update", { message, assistantMessageEvent: { type: "text_delta" } });
  const live = f.read();
  assert.deepEqual(live, { tools: [], waiting: false, truncated: false, messages: [
    { role: "user", text: "same" }, { role: "user", text: "same" }, { role: "assistant", text: "same" },
  ] });
  f.emit("message_end", { message });
  f.add(message);
  assert.deepEqual(f.read(), live);
});

test("skill history shows only invocations, even when the expanded body exceeds the chat budget", () => {
  const f = fixture();
  const skill = `<skill name="demo" location="/private/demo/SKILL.md">\n${"private".repeat(5000)}\n</skill>`;
  f.add({ role: "user", content: skill });
  f.add({ role: "user", content: [{ type: "text", text: skill + "\n\nexplain" }, { type: "text", text: " this" }] });
  f.add({ role: "user", content: skill.replace("\n</skill>", "\n</skill>\n\nprivate instructions\n</skill>") });
  f.add({ role: "user", content: `first prompt\n\n${skill}\n\nexplain\n\n${skill}\n\nlast prompt` });
  f.add({ role: "user", content: [{ type: "text", text: "draft <ski" }, { type: "text", text: skill.slice(4) }] });
  f.add({ role: "user", content: `draft\n\n${skill.slice(0, -8)}` });
  f.add({ role: "user", content: `prefix ${skill.replace("private", skill)}` });
  assert.deepEqual(f.read().messages.map(m => m.text), [
    "/skill:demo", "/skill:demo explain this", "[Skill invocation]",
    "first prompt\n\n/skill:demo explain\n\n/skill:demo last prompt", "draft /skill:demo",
    "[Skill invocation]", "[Skill invocation]",
  ]);
});

test("skill-like placeholders remain visible but malformed skill tags stay private", () => {
  const f = fixture();
  const prompt = "Replace <skill-name> with demo";
  const skill = '<skill name="demo" location="/private/SKILL.md">\nprivate instructions\n</skill>';
  f.add({ role: "user", content: prompt });
  f.add({ role: "user", content: `${prompt}\n\n${skill}\n\nedit <skill-name>` });
  for (const tag of ["<skill>", "<skill/>", "<skill\tname=", "</skill", "<skill"]) {
    f.add({ role: "user", content: `private ${tag}` });
  }
  const messages = f.read().messages.map(m => m.text);
  assert.deepEqual(messages.slice(0, 2), [prompt, `${prompt}\n\n/skill:demo edit <skill-name>`]);
  assert.deepEqual(messages.slice(2), Array(5).fill("[Skill invocation]"));
});

test("hidden message events never schedule chat work", () => {
  const f = fixture();
  const message = { role: "assistant", content: [{ type: "thinking", thinking: "private" }] };
  for (const type of ["thinking_start", "thinking_delta", "thinking_end", "toolcall_start", "toolcall_delta", "toolcall_end"]) {
    f.emit("message_update", { assistantMessageEvent: { type }, message });
  }
  f.emit("message_end", { message });
  f.emit("message_end", { message: { role: "toolResult" } });
  assert.equal(f.changes, 0);
  f.emit("message_update", { assistantMessageEvent: { type: "text_delta" }, message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } });
  assert.equal(f.changes, 1);
});

test("complete questions reserve room before chat; oversized forms stay at the desk", () => {
  const f = fixture();
  f.add({ role: "user", content: "界".repeat(20000) });
  f.emit("ui_prompt_start");
  const form = { id: "open", questions: [{ question: "Pick one", options: [{ label: "First", preview: "界".repeat(3900) }, { label: "Second" }] }] };
  const view = f.read(form);
  assert.deepEqual(view.questionnaire, form);
  assert(view.truncated && Buffer.byteLength(JSON.stringify(view)) <= 15000);
  form.questions[0].options[0].preview += "界".repeat(1000);
  const large = f.read(form);
  assert(large.waiting && !large.questionnaire);
  assert(Buffer.byteLength(JSON.stringify(large)) <= 15000);
});

test("oversized text and tool names stay bounded and preserve the latest reply", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.add({ role: "user", content: String(i) });
  assert.equal(f.read().messages.length, 24);
  for (let i = 0; i < 20; i++) f.emit("tool_execution_start", { toolCallId: String(i), toolName: "\0".repeat(200) });
  for (const value of ["a", "界", "🦊", "\0", "\n"]) {
    f.emit("message_update", { assistantMessageEvent: { type: "text_delta" },
      message: { role: "assistant", content: [{ type: "text", text: value.repeat(100000) + "end" }] } });
    const result = f.read();
    assert(result.truncated);
    assert.equal(result.tools.length, 8);
    assert.equal(result.messages.length, 1);
    assert(result.messages[0].text.endsWith("end"));
    assert(Buffer.byteLength(JSON.stringify(result)) <= 15000);
  }
});
