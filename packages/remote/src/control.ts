import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandLifetime, type Command, type Grant, type Receipt } from "./protocol.ts";

// Pi's sendUserMessage returns void. Correlate prompt events with the actual
// submission, not an identical message typed later at the desk.
export function control(pi: ExtensionAPI, report: (grant: string, receipt: Receipt) => void) {
  const submission = new AsyncLocalStorage<{ command: Command; seen: boolean }>();
  let share: string | undefined, grant: Grant | undefined;
  let run = randomUUID();
  let signal: AbortSignal | undefined;
  let waiting = false, compacting = false;
  let aborted = false;
  let input: Command | undefined, stop: Command | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let dequeue: (() => void) | undefined;
  let submitted = false;

  function finish(command: Command, status: Receipt["status"], reason?: string) {
    if (input === command) {
      dequeue?.();
      dequeue = undefined;
      clearTimeout(timeout);
      input = undefined;
    }
    if (stop === command) stop = undefined;
    report(command.grant, { id: command.id, status, reason });
  }
  function valid(command: Command, ctx: ExtensionContext) {
    if (!grant || grant.until <= Date.now() || grant.id !== command.grant || share !== command.share
      || run !== command.run || waiting || compacting) return false;
    if (command.action === "prompt") return ctx.isIdle() && !signal;
    return !ctx.isIdle() && !!signal && !signal.aborted && signal === ctx.signal;
  }
  function submit(command: Command, ctx: ExtensionContext) {
    if (!valid(command, ctx) || ctx.hasPendingMessages()) return finish(command, "rejected", "Access, run or queue changed.");
    submitted = true;
    timeout = setTimeout(() => finish(command, "uncertain"), 10000);
    try {
      submission.run({ command, seen: false }, () => {
        if (command.action === "steer") pi.sendUserMessage(command.text!, { deliverAs: "steer" });
        else pi.sendUserMessage(command.text!);
      });
    } catch { finish(command, "uncertain"); }
  }
  function execute(command: Command, ctx: ExtensionContext) {
    if (compacting) return finish(command, "rejected", "Pi may have queued input during compaction. Wait for it to finish.");
    if (!valid(command, ctx) || Date.now() - command.issued >= commandLifetime || stop) {
      return finish(command, "rejected", "Access or run changed. Check the terminal.");
    }
    // Interactive ctx.abort() drains the queues into the editor *before*
    // signalling abort. Never call it with queued input, even with no draft.
    if (input || ctx.hasPendingMessages()) return finish(command, "rejected", "Input pending. Wait for Pi to take it first.");
    if (command.action === "stop") {
      stop = command;
      try {
        ctx.abort();
        aborted = signal?.aborted === true;
      } catch { finish(command, "uncertain"); }
      return;
    }
    input = command;
    submitted = false;
    if (command.action === "prompt") return submit(command, ctx);
    // Keep the steer out of Pi's non-cancellable queue until the next
    // delivery boundary. No transport round trip on the agent's path.
    dequeue = pi.on("turn_end", (event, ctx) => {
      if (input !== command) return;
      dequeue?.();
      dequeue = undefined;
      if (event.outcome !== "completed") return finish(command, "rejected", "Run ended before steering.");
      submit(command, ctx);
    });
  }
  pi.on("input", (event, ctx) => {
    const source = submission.getStore();
    if (source && !source.seen && event.source === "extension") {
      source.seen = true;
      const { command } = source;
      if (input !== command || !valid(command, ctx) || event.text !== command.text || ctx.hasPendingMessages()) {
        if (input === command) finish(command, "rejected", "Access or run changed.");
        return { action: "handled" };
      }
    } else if (input && submitted) finish(input, "uncertain");
  });
  pi.on("agent_start", (_, ctx) => {
    run = randomUUID();
    signal = ctx.signal;
    if (input && submission.getStore()?.command !== input) finish(input, "uncertain");
  });
  pi.on("message_start", ({ message }, ctx) => {
    if (!input || !submitted || message.role !== "user") return;
    const content = message.content;
    const text = typeof content === "string" ? content : content.length === 1 && content[0].type === "text" && content[0].text;
    const matches = input.action === "prompt" ? submission.getStore()?.command === input : input.run === run && signal === ctx.signal;
    finish(input, matches && text === input.text ? "started" : "uncertain");
  });
  pi.on("agent_end", () => {
    if (input) finish(input, submitted ? "uncertain" : "rejected", submitted ? undefined : "Run ended before steering.");
    signal = undefined;
  });
  pi.on("agent_settled", () => {
    run = randomUUID();
    if (stop) finish(stop, aborted ? "stopped" : "uncertain");
  });
  pi.on("session_tree", () => { run = randomUUID(); });
  pi.on("ui_prompt_start", () => { waiting = true; });
  pi.on("ui_prompt_end", () => { waiting = false; });
  pi.on("session_before_compact", () => { compacting = true; });
  pi.on("session_compact", () => { compacting = false; });
  pi.on("session_compact_failed", () => { compacting = false; });
  return {
    get run() { return run; }, execute,
    bind(id?: string, approval?: Grant) {
      if (input) finish(input, submitted ? "uncertain" : "rejected", "Control ended.");
      stop = undefined;
      share = id;
      grant = approval;
    },
  };
}
