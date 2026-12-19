import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandLifetime, type Command, type Grant, type Receipt } from "./protocol.ts";

export const steerType = "pi-remote-steer";

interface Submission {
  command: Command;
  ticket: string;
  phase: "sent" | "input" | "starting" | "message" | "done";
  signal?: AbortSignal;
  cancelled?: boolean;
}

// Pi can resume an old before_agent_start in a reloaded extension. Share
// only the async identity carrier: grants and pending commands stay local.
const key = Symbol.for("@lwlee2608/pi-remote/submission/v1");
const runtime = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<Submission> };
const submission = runtime[key] ??= new AsyncLocalStorage<Submission>();
const prefix = "[pi-remote-prompt:";

export function control(pi: ExtensionAPI, report: (grant: string, receipt: Receipt) => void) {
  let share: string | undefined, grant: Grant | undefined;
  let run = randomUUID();
  let signal: AbortSignal | undefined;
  let waiting = false, compacting = false;
  let aborted = false;
  let input: Command | undefined, stop: Command | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let dequeue: (() => void) | undefined;
  let submitted = false;
  let pendingTicket: string | undefined;

  function finish(command: Command, status: Receipt["status"], reason?: string) {
    if (input === command) {
      dequeue?.();
      dequeue = undefined;
      clearTimeout(timeout);
      pendingTicket = undefined;
      input = undefined;
    }
    if (stop === command) stop = undefined;
    report(command.grant, { id: command.id, status, reason });
  }
  function authorized(command: Command) {
    const now = Date.now();
    return command.issued <= now && now - command.issued < commandLifetime
      && grant && grant.until > now && grant.id === command.grant && share === command.share
      && !waiting && !compacting;
  }
  function valid(command: Command, ctx: ExtensionContext) {
    if (run !== command.run || !authorized(command)) return false;
    if (command.action === "prompt") return ctx.isIdle() && !signal;
    return !ctx.isIdle() && !!signal && !signal.aborted && signal === ctx.signal;
  }
  function submit(command: Command, ctx: ExtensionContext) {
    if (!valid(command, ctx) || ctx.hasPendingMessages()) return finish(command, "rejected", "Request expired or access, run or queue changed.");
    clearTimeout(timeout);
    submitted = true;
    timeout = setTimeout(() => finish(command, "uncertain"), 10000);
    try {
      if (command.action === "steer") {
        // This goes straight into the running loop as model-facing user text.
        // sendUserMessage awaits input hooks and can instead start a new run.
        pi.sendMessage({ customType: steerType, content: command.text!, display: true, details: command.id }, { deliverAs: "steer" });
      } else {
        // Pi defers prompts during agent_settled outside the submitting
        // async context. Only hand Pi an opaque ticket until input accepts it.
        const ticket = pendingTicket = `${prefix}${randomUUID()}]`;
        submission.run({ command, ticket, phase: "sent" }, () => pi.sendUserMessage(ticket));
      }
    } catch { finish(command, "uncertain"); }
  }
  function execute(command: Command, ctx: ExtensionContext) {
    if (compacting) return finish(command, "rejected", "Pi may have queued input during compaction. Wait for it to finish.");
    if (!valid(command, ctx) || stop) {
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
    timeout = setTimeout(() => finish(command, "rejected", "Steer expired before the next turn."), command.issued + commandLifetime - Date.now());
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
    if (event.source === "extension" && source?.phase === "sent") {
      const { command } = source;
      source.phase = "done";
      if (input === command && event.text === source.ticket && valid(command, ctx) && !ctx.hasPendingMessages()) {
        source.phase = "input";
        return { action: "transform", text: command.text! };
      }
      if (input === command) finish(command, "rejected", "Access or run changed.");
      return { action: "handled" };
    }
    if (event.source === "extension" && event.text.startsWith(prefix)) {
      if (event.text === pendingTicket && input) finish(input, "rejected", "Pi was still finishing a run.");
      return { action: "handled" };
    }
    if (input?.action === "prompt" && submitted) finish(input, "uncertain");
  });
  // The async submission survives bind(), timeouts and competing desk input.
  // Claim only its initial run, never a retry or a later queued user message.
  function checkStartup(source: Submission, ctx: ExtensionContext, sameRun = true) {
    if (source.cancelled) return;
    const { command, signal: owner } = source;
    // An invalidated Pi context throws on access. Still redact at message_end.
    source.cancelled = true;
    try {
      const live = owner && owner === ctx.signal && !owner.aborted;
      if (live && sameRun && input === command && authorized(command)) {
        source.cancelled = false;
        return;
      }
      if (input === command) finish(command, "rejected", "Prompt expired or control changed before startup.");
      if (live && !compacting && !ctx.hasPendingMessages()) ctx.abort();
    } catch { /* Reload invalidated the runner. */ }
  }
  pi.on("agent_start", (_, ctx) => {
    const source = submission.getStore();
    if (source?.phase === "input") {
      source.phase = "starting";
      try { source.signal = signal = ctx.signal; } catch { source.cancelled = true; }
      checkStartup(source, ctx, run === source.command.run);
    } else {
      signal = ctx.signal;
      if (input) finish(input, "uncertain");
    }
    run = randomUUID();
  });
  pi.on("message_start", ({ message }, ctx) => {
    const source = submission.getStore();
    if (message.role === "user" && source?.phase === "starting") {
      source.phase = "message";
      checkStartup(source, ctx);
    }
    if (input?.action !== "steer" || !submitted || message.role !== "custom" || message.customType !== steerType || message.details !== input.id) return;
    const matches = input.run === run && signal === ctx.signal && message.content === input.text;
    finish(input, matches ? "started" : "uncertain");
  });
  pi.on("message_end", ({ message }, ctx) => {
    const source = submission.getStore();
    if (source?.phase !== "message" || message.role !== "user") return;
    checkStartup(source, ctx);
    source.phase = "done";
    // Pi persists even aborted prompts. Remove rejected instructions from
    // future model context, also when abort would drain a desk queue.
    if (source.cancelled) return { message: { ...message, content: "[Remote prompt cancelled]" } };
    const content = message.content;
    const text = typeof content === "string" ? content : content.length === 1 && content[0].type === "text" && content[0].text;
    finish(source.command, text === source.command.text ? "started" : "uncertain");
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
