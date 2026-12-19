import { type AssistantMessage, createAssistantMessageEventStream, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";

// Test-only provider. The desktop prompt holds the tool open until the test
// has switched conversations, disconnected and returned.
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "local_check", label: "Local check", description: "Wait at the desk", parameters: Type.Object({}),
    async execute(_id, _args, signal, _update, ctx) {
      await ctx.ui.input("Private desk question", undefined, { signal });
      return { content: [{ type: "text", text: "Secret tool output" }], details: undefined };
    },
  });
  pi.registerProvider("offline", {
    api: "offline", apiKey: "test-only",
    models: [{ id: "chat", name: "Offline chat", baseUrl: "https://invalid.invalid", reasoning: false, input: ["text"],
      contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: "pending", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(async () => {
        const last = context.messages.at(-1);
        const check = last?.role === "user" && JSON.stringify(last.content).includes("Alpha");
        const text = { type: "text" as const, text: "" };
        stream.push({ type: "start", partial: message });
        message.content.push(text);
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        for (const delta of check ? ["First fragment", " and second fragment"] : [last?.role === "toolResult" ? "Alpha complete" : "Beta complete"]) {
          if (text.text) await sleep(2200);
          text.text += delta;
          stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
        }
        stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: message });
        if (check) {
          const toolCall: ToolCall = { type: "toolCall", id: "check", name: "local_check", arguments: {} };
          message.content.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: message });
        }
        message.stopReason = check ? "toolUse" : "stop";
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      });
      return stream;
    },
  });
}
