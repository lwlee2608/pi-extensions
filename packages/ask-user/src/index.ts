import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { display } from "./display.ts";
import { runQuestionnaire } from "./questionnaire.ts";
import { description, parameters, validate } from "./schema.ts";
import type { RemoteQuestionnaire } from "./remote.ts";
import type { Result } from "./result.ts";
import type { Usage } from "@earendil-works/pi-ai";
import { addUsage, type Request } from "./explain.ts";

export interface RemoteQuestion { question: string; options: string[]; answer(option: number): boolean }

export default function (pi: ExtensionAPI): void {
  const pending = new Set<AbortController>();
  let lastRequest: Request | undefined;
  pi.on("context_with_system", event => { lastRequest = event.messages; });
  const excludeOutsideTerminal = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") {
      const active = pi.getActiveTools();
      if (active.includes("ask_user_question")) pi.setActiveTools(active.filter(name => name !== "ask_user_question"));
    }
  };
  pi.on("session_start", (event, ctx) => { lastRequest = undefined; excludeOutsideTerminal(event, ctx); });
  pi.on("before_agent_start", excludeOutsideTerminal);
  pi.on("session_shutdown", () => {
    for (const controller of pending) controller.abort();
    pending.clear();
  });
  pi.registerTool<typeof parameters, Result>({
    name: "ask_user_question", label: "Ask user", description, parameters,
    exposure: "model-only", executionMode: "sequential",
    async execute(_id, params, signal, _update, ctx) {
      validate(params);
      const controller = new AbortController();
      pending.add(controller);
      let form: RemoteQuestionnaire | undefined, single: RemoteQuestion | undefined;
      let opening = false;
      function close() {
        if (single) pi.events.emit("ask-user:close", single);
        if (form) pi.events.emit("ask-user:questionnaire:close", form);
        single = form = undefined;
      }
      try {
        let usage: Usage | undefined;
        const result = await runQuestionnaire(ctx, params, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, {
          lastRequest: () => lastRequest,
          onUsage: next => { usage = addUsage(usage, next); },
          // A synchronous answer during open must not overtake later listeners.
          onClose: () => opening ? queueMicrotask(close) : close(),
          onRemote(respond) {
            const questions = params.questions.map(({ header, question, multiSelect, options }) => ({
              header, question, multiSelect, options: options.map(({ label, description, preview }) => ({ label, description, preview })),
            }));
            opening = true;
            const [first] = questions;
            if (questions.length === 1 && !first.multiSelect) {
              single = { question: first.question, options: first.options.map(option => option.label),
                answer: option => respond({ answers: [{ selected: [option] }] }) };
              pi.events.emit("ask-user:open", single);
            }
            form = { questions, respond };
            pi.events.emit("ask-user:questionnaire:open", form);
            opening = false;
          },
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result, ...(usage ? { usage } : {}) };
      } finally {
        pending.delete(controller);
        close();
      }
    },
    renderCall(args, theme) {
      const count = args.questions?.length ?? 0;
      return new Text(theme.fg("toolTitle", `Ask user · ${count} question${count === 1 ? "" : "s"}`), 0, 0);
    },
    renderResult(result, _options, theme, context) {
      const details = result.details;
      if (!details) return new Text(display(result.content.filter(item => item.type === "text").map(item => item.text).join("\n")), 0, 0);
      if (details.cancelled) return new Text(theme.fg("warning", "Questionnaire cancelled"), 0, 0);
      const lines = details.answers.map(answer => {
        const question = context?.args?.questions?.[answer.questionIndex - 1]?.question;
        const label = question ? `${display(question)} ${theme.fg("muted", "→")}` : `${answer.questionIndex}.`;
        const value = theme.fg("accent", display([...answer.selected, answer.custom].filter(Boolean).join("; ")));
        return `${theme.fg("muted", "·")} ${label} ${value}${answer.notes ? `\n  ${theme.fg("muted", `Note: ${display(answer.notes)}`)}` : ""}`;
      });
      if (details.globalNote) lines.push(`Global note: ${display(details.globalNote)}`);
      if (details.chat) lines.unshift(theme.fg("warning", "User wants to chat about this"));
      return new Text(lines.join("\n"), 0, 0);
    },
  });
}
