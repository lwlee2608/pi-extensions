import { type AssistantMessage, createAssistantMessageEventStream, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";

// Test-only provider. The desktop prompt holds the tool open until the test
// has switched conversations, disconnected and returned.
export default function (pi: ExtensionAPI) {
  // Delay an extension-injected steer past settlement if it takes Pi's
  // prompt path. The steer must instead reach the model in the original run.
  let runs = 0;
  pi.on("agent_start", () => { runs++; });
  pi.on("input", async event => {
    if (event.source === "extension" && event.text === "Private steer once") await sleep(500);
  });
  let originalRun: number | undefined;
  let pauseSettlement = false;
  pi.on("agent_settled", async (_, ctx) => {
    if (!pauseSettlement) return;
    pauseSettlement = false;
    ctx.ui.notify("Pausing settlement");
    for (let i = 0; i < 200 && !existsSync(`${homedir()}/release-settlement`); i++) await sleep(50);
  });
  pi.on("before_agent_start", async (event, ctx) => {
    pauseSettlement = event.prompt === "Hold settlement";
    const flag = `${homedir()}/pause-startup`;
    if (!existsSync(flag)) return;
    const reason = readFileSync(flag, "utf8");
    unlinkSync(flag);
    if (!/^\[pi-remote-prompt:[\w-]{36}\]$/.test(event.prompt)) writeFileSync(`${homedir()}/unauthorized`, "");
    ctx.ui.notify(`Pausing startup: ${reason}`);
    for (let i = 0; i < 200 && !existsSync(`${homedir()}/release-${reason}`); i++) await sleep(50);
  });
  pi.on("turn_start", async (event, ctx) => {
    if (!event.turnIndex || !existsSync(`${homedir()}/pause-steer`)) return;
    ctx.ui.notify("Steer queued in Pi");
    for (let i = 0; i < 200 && !existsSync(`${homedir()}/release-steer`); i++) await sleep(50);
  });
  pi.registerTool({
    name: "local_check", label: "Local check", description: "Wait at the desk", parameters: Type.Object({}),
    async execute(_id, _args, signal, _update, ctx) {
      await ctx.ui.input("Private desk question", undefined, { signal });
      return { content: [{ type: "text", text: "Secret tool output" }], details: undefined };
    },
  });
  pi.on("tool_result", event => {
    if (event.toolName === "ask_user_question") appendFileSync(`${homedir()}/results`, JSON.stringify(event.content) + "\n");
  });
  pi.registerProvider("offline", {
    api: "offline", apiKey: "test-only",
    models: [{ id: "chat", name: "Offline chat", baseUrl: "https://invalid.invalid", reasoning: false, input: ["text"],
      contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      if (/Blocked startup |Forbidden deferred|Revoked steering/.test(JSON.stringify(context.messages)) || JSON.stringify(context.messages.at(-1)).includes("[Remote prompt cancelled]")) {
        writeFileSync(`${homedir()}/unauthorized`, "");
      }
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: "pending", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      queueMicrotask(async () => {
        const last = context.messages.at(-1);
        const opaque = last?.role === "user" && JSON.stringify(last.content).includes("pi-remote-prompt:");
        const cancelled = last?.role === "user" && JSON.stringify(last.content).includes("[Remote steer cancelled]");
        const ask = last?.role === "user" && JSON.stringify(last.content).includes("Ask batch");
        const answered = last?.role === "toolResult" && last.toolName === "ask_user_question";
        const check = last?.role === "user" && JSON.stringify(last.content).includes("Alpha");
        const hold = last?.role === "user" && JSON.stringify(last.content).includes("Mobile run");
        if (hold) originalRun = runs;
        const sameRun = last?.role === "user" && JSON.stringify(last.content).includes("Private steer once") && originalRun === runs;
        const text = { type: "text" as const, text: "" };
        stream.push({ type: "start", partial: message });
        message.content.push(text);
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        if (last?.role === "user" && JSON.stringify(last.content).includes("The user is answering your ask_user_question")) {
          text.text = "Explanation in progress";
          stream.push({ type: "text_delta", contentIndex: 0, delta: text.text, partial: message });
          for (let i = 0; i < 400 && !existsSync(`${homedir()}/release-explanation`); i++) await sleep(50);
          message.stopReason = "aborted";
          message.errorMessage = "Explanation aborted";
          stream.push({ type: "error", reason: "aborted", error: message });
          stream.end();
          return;
        }
        const reply = ask ? ["Please choose"] : answered ? ["Decisions received"] : opaque ? ["Only an opaque ticket arrived"] : cancelled ? ["Steer was withheld"]
          : hold ? ["Working remotely", " · finished"] : check ? ["First fragment", " and second fragment"]
          : [sameRun ? "Steered in the original run" : last?.role === "toolResult" ? "Alpha complete" : "Beta complete"];
        for (const delta of reply) {
          if (text.text) {
            try { await sleep(hold ? 3500 : 2200, undefined, { signal: options?.signal }); }
            catch {
              message.stopReason = "aborted";
              message.errorMessage = "Operation aborted";
              stream.push({ type: "error", reason: "aborted", error: message });
              stream.end();
              return;
            }
          }
          text.text += delta;
          stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
        }
        stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial: message });
        if (check || ask) {
          const toolCall: ToolCall = ask ? { type: "toolCall", id: `ask-${runs}`, name: "ask_user_question", arguments: { questions: [
            { header: "Storage", question: "Which database?", options: [
              { label: "SQLite", description: "Local only", preview: "Private preview <img src=x>" }, { label: "PostgreSQL" },
            ] },
            { question: "Which features?", multiSelect: true, options: [{ label: "Export" }, { label: "Search" }] },
          ] } } : { type: "toolCall", id: "check", name: "local_check", arguments: {} };
          message.content.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: message });
        }
        message.stopReason = check || ask ? "toolUse" : "stop";
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      });
      return stream;
    },
  });
}
