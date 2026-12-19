import { parseSkillBlock, type ExtensionAPI, type ExtensionContext, type MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import { steerType } from "./control.ts";

export interface Questionnaire {
  id: string;
  questions: { header?: string; question: string; multiSelect?: boolean;
    options: { label: string; description?: string; preview?: string }[] }[];
}

export interface Conversation {
  questionnaire?: Questionnaire;
  messages: { role: "user" | "assistant"; text: string }[];
  tools: { name: string; status: "Running" | "Done" | "Failed" }[];
  waiting: boolean;
  truncated: boolean;
}

type Message = MessageUpdateEvent["message"];

// Restoring a queue joins expanded skills, plain prompts and the editor draft.
// Scan before truncation and hide the whole message if boundaries are unclear.
function redactSkills(text: string) {
  const hidden = "[Skill invocation]";
  let start: number | undefined, cursor = 0, result = "";
  for (const match of text.matchAll(/<\/?skill(?=[\s/>]|$)/g)) {
    if (match[0] === "<skill") {
      if (start !== undefined) return hidden;
      start = match.index;
      continue;
    }
    if (start === undefined || !text.startsWith("</skill>", match.index)) return hidden;
    const end = match.index + "</skill>".length;
    const skill = parseSkillBlock(text.slice(start, end));
    if (!skill || skill.userMessage) return hidden;
    result += text.slice(cursor, start) + `/skill:${skill.name}`;
    cursor = end;
    if (text.startsWith("\n\n", cursor)) { result += " "; cursor += 2; }
    start = undefined;
  }
  return start === undefined ? result + text.slice(cursor) : hidden;
}

// Walk back from the leaf, never through sibling branches. Budget escaped UTF-8,
// not characters: even one pasted message can exceed the entire relay frame.
function recent(ctx: ExtensionContext, remaining: number, partial?: Message) {
  const messages: Conversation["messages"] = [];
  let truncated = false;
  function add(message: Message) {
    const { role } = message;
    if (role !== "user" && role !== "assistant") return;
    let text = "";
    if (role === "user") {
      const content = message.content;
      text = redactSkills(typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join(""));
    } else {
      const content = message.content;
      for (let i = content.length - 1; i >= 0 && i >= content.length - 256; i--) {
        const block = content[i];
        if (block.type !== "text") continue;
        text = block.text.slice(-remaining - 1) + (text ? "\n" + text : "");
        if (text.length > remaining) break;
      }
      if (content.length > 256) truncated = true;
    }
    if (!text) return;
    const size = (length: number) => Buffer.byteLength(JSON.stringify({ role, text: text.slice(text.length - length) })) + 1;
    let length = Math.min(remaining, text.length);
    if (size(length) > remaining) {
      let low = 0, high = length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (size(mid) <= remaining) low = mid;
        else high = mid - 1;
      }
      length = low;
    }
    if (length < text.length) truncated = true;
    if (length > 0) {
      remaining -= size(length);
      messages.push({ role, text: text.slice(-length).replace(/^[\uDC00-\uDFFF]/, "�") });
    } else remaining = 0;
  }
  if (partial) add(partial);
  const session = ctx.sessionManager;
  let entry = session.getLeafEntry();
  for (let i = 0; entry && i < 256 && remaining > 40 && messages.length < 24; i++) {
    if (entry.type === "message") add(entry.message);
    else if (entry.type === "custom_message" && entry.customType === steerType && entry.display && typeof entry.content === "string") {
      add({ role: "user", content: entry.content, timestamp: Date.parse(entry.timestamp) });
    }
    entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
  }
  return { messages: messages.reverse(), truncated: truncated || !!entry };
}

export function conversation(pi: ExtensionAPI, changed: (ctx: ExtensionContext) => void) {
  let partial: Message | undefined;
  let waiting = false;
  const tools = new Map<string, Conversation["tools"][number]>();
  function clear(_: unknown, ctx: ExtensionContext) {
    tools.clear();
    partial = undefined;
    changed(ctx);
  }
  function tool(id: string, name: string, status: Conversation["tools"][number]["status"], ctx: ExtensionContext) {
    tools.set(id, { name: name.slice(0, 40), status });
    if (tools.size > 8) tools.delete(tools.keys().next().value!);
    changed(ctx);
  }
  pi.on("agent_start", clear);
  pi.on("session_tree", clear);
  pi.on("agent_settled", (_, ctx) => {
    partial = undefined;
    for (const [id, item] of tools) if (item.status === "Running") tools.delete(id);
    changed(ctx);
  });
  pi.on("message_update", ({ message, assistantMessageEvent: event }, ctx) => {
    if (message.role !== "assistant" || (event.type !== "text_delta" && event.type !== "text_end")) return;
    partial = message;
    changed(ctx);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "assistant") {
      if (!partial && !message.content.some(block => block.type === "text")) return;
      partial = undefined;
    } else if (message.role !== "user" && !(message.role === "custom" && message.customType === steerType)) return;
    // Pi persists the finalized message after this hook; read it on the next flush.
    changed(ctx);
  });
  pi.on("tool_execution_start", (e, ctx) => tool(e.toolCallId, e.toolName, "Running", ctx));
  pi.on("tool_execution_end", (e, ctx) => tool(e.toolCallId, e.toolName, e.isError ? "Failed" : "Done", ctx));
  pi.on("ui_prompt_start", (_, ctx) => { waiting = true; changed(ctx); });
  pi.on("ui_prompt_end", (_, ctx) => { waiting = false; changed(ctx); });
  pi.on("session_info_changed", (_, ctx) => changed(ctx));
  return (ctx: ExtensionContext, questionnaire?: Questionnaire): Conversation => {
    // Keep the entire question (including previews) or fall back to the desk.
    // Never let it push a snapshot past the IPC or encrypted frame limit.
    const bytes = questionnaire ? Buffer.byteLength(JSON.stringify(questionnaire)) : 0;
    const include = questionnaire && bytes <= 12000;
    return { ...recent(ctx, 12500 - (include ? bytes : 0), partial), tools: [...tools.values()], waiting,
      ...(include ? { questionnaire } : {}) };
  };
}
