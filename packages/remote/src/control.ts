import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandLifetime, fitsResponse, type Command, type Grant, type Receipt } from "./protocol.ts";

export const steerType = "pi-remote-steer";

interface Submission {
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

export function control(pi: ExtensionAPI, report: (grant: string, receipt: Receipt) => void,
  respond?: (id: string, response: unknown) => boolean) {
  let share: string | undefined, grant: Grant | undefined;
  let run = randomUUID();
  let signal: AbortSignal | undefined;
  let waiting = false, compacting = false;
  let aborted = false;
  let input: Command | undefined, stop: Command | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let dequeue: (() => void) | undefined;
  let pendingTicket: string | undefined, delivering: string | undefined;

  function finish(command: Command, status: Receipt["status"], reason?: string) {
    if (input === command) {
      dequeue?.();
      dequeue = undefined;
      clearTimeout(timeout);
      pendingTicket = delivering = undefined;
      input = undefined;
    }
    if (stop === command) stop = undefined;
    report(command.grant, { id: command.id, status, reason });
  }
  function authorized(command: Command) {
    const now = Date.now();
    return command.issued <= now && now - command.issued < commandLifetime
      && grant && grant.until > now && grant.id === command.grant && share === command.share
      && (command.action === "respond" ? waiting : !waiting) && !compacting;
  }
  function valid(command: Command, ctx: ExtensionContext) {
    if (run !== command.run || !authorized(command)) return false;
    if (command.action === "prompt") return ctx.isIdle() && !signal;
    return !ctx.isIdle() && !!signal && !signal.aborted && signal === ctx.signal;
  }
  function submit(command: Command, ctx: ExtensionContext) {
    if (!valid(command, ctx) || ctx.hasPendingMessages()) return finish(command, "rejected", "Request expired or access, run or queue changed.");
    clearTimeout(timeout);
    timeout = setTimeout(() => finish(command, "uncertain"), 10000);
    // Only a live delivery handler can release text. Pi may compact after
    // queueing a steer or reload without Remote during prompt startup.
    const ticket = pendingTicket = `${prefix}${randomUUID()}]`;
    try {
      if (command.action === "steer") {
        // This goes straight into the running loop as model-facing user text.
        // sendUserMessage awaits input hooks and can instead start a new run.
        pi.sendMessage({ customType: steerType, content: ticket, display: true, details: ticket }, { deliverAs: "steer" });
      } else submission.run({ ticket, phase: "sent" }, () => pi.sendUserMessage(ticket));
    } catch { finish(command, "uncertain"); }
  }
  function execute(command: Command, ctx: ExtensionContext) {
    if (compacting) return finish(command, "rejected", "Pi may have queued input during compaction. Wait for it to finish.");
    if (!valid(command, ctx) || stop) {
      return finish(command, "rejected", "Access or run changed. Check the terminal.");
    }
    if (command.action === "respond") {
      // Completing a live tool is not a new message. It must also work when
      // a steer is waiting for this very turn to finish.
      const ok = command.questionnaire && fitsResponse(command.response) && respond?.(command.questionnaire, command.response);
      return ok ? finish(command, "accepted") : finish(command, "rejected", "Question closed or answer invalid.");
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
      source.phase = "done";
      if (input?.action === "prompt" && pendingTicket === source.ticket) {
        if (event.text === source.ticket && valid(input, ctx) && !ctx.hasPendingMessages()) {
          source.phase = "input";
          return { action: "continue" };
        }
        finish(input, "rejected", "Access or run changed.");
      }
      return { action: "handled" };
    }
    if (event.source === "extension" && event.text.startsWith(prefix)) {
      if (event.text === pendingTicket && input) finish(input, "rejected", "Pi was still finishing a run.");
      return { action: "handled" };
    }
    if (input?.action === "prompt") finish(input, "uncertain");
  });
  // The async submission survives bind(), timeouts and competing desk input.
  // Claim only its initial run, never a retry or a later queued user message.
  function checkStartup(source: Submission, ctx: ExtensionContext, sameRun = true) {
    if (source.cancelled) return;
    const owner = source.signal;
    const command = source.ticket === pendingTicket ? input : undefined;
    // An invalidated Pi context throws on access. Still redact at message_end.
    source.cancelled = true;
    try {
      const live = owner && owner === ctx.signal && !owner.aborted;
      if (live && sameRun && command?.action === "prompt" && authorized(command)) {
        source.cancelled = false;
        return;
      }
      if (command) finish(command, "rejected", "Prompt expired or control changed before startup.");
      if (live && !compacting && !ctx.hasPendingMessages()) ctx.abort();
    } catch { /* Reload invalidated the runner. */ }
  }
  pi.on("agent_start", (_, ctx) => {
    const source = submission.getStore();
    if (source?.phase === "input") {
      source.phase = "starting";
      try { source.signal = signal = ctx.signal; } catch { source.cancelled = true; }
      checkStartup(source, ctx, run === input?.run);
    } else {
      signal = ctx.signal;
      if (input) finish(input, "uncertain");
    }
    run = randomUUID();
  });
  // Pi renders the live row at message_start, then persists the message_end
  // replacement for the model. Recheck on both sides of other async handlers.
  pi.on("message_start", ({ message }, ctx) => {
    const source = submission.getStore();
    if (message.role === "user" && source?.phase === "starting") {
      const content = message.content;
      const text = typeof content === "string" ? content : content.length === 1 && content[0].type === "text" && content[0].text;
      source.phase = "message";
      checkStartup(source, ctx, text === source.ticket);
      message.content = source.cancelled ? "[Remote prompt cancelled]" : input!.text!;
    } else if (message.role === "custom" && message.customType === steerType) {
      if (input?.action === "steer" && pendingTicket && message.details === pendingTicket && message.content === pendingTicket && valid(input, ctx)) {
        delivering = pendingTicket;
        message.content = input.text!;
      } else message.content = "[Remote steer cancelled]";
    }
  });
  pi.on("message_end", ({ message }, ctx) => {
    const source = submission.getStore();
    if (message.role === "user" && source?.phase === "message") {
      checkStartup(source, ctx);
      source.phase = "done";
      if (source.cancelled) return { message: { ...message, content: "[Remote prompt cancelled]" } };
    } else if (message.role === "custom" && message.customType === steerType) {
      if (input?.action !== "steer" || !pendingTicket || message.details !== pendingTicket || delivering !== pendingTicket || !valid(input, ctx)) {
        if (input?.action === "steer" && message.details === pendingTicket) finish(input, "rejected", "Steer expired or access changed.");
        return { message: { ...message, content: "[Remote steer cancelled]" } };
      }
    } else return;
    const command = input!;
    finish(command, "started");
    return { message: { ...message, content: command.text! } };
  });
  pi.on("agent_end", () => {
    if (input) finish(input, pendingTicket ? "uncertain" : "rejected", pendingTicket ? undefined : "Run ended before steering.");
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
      if (input) finish(input, pendingTicket ? "uncertain" : "rejected", "Control ended.");
      stop = undefined;
      share = id;
      grant = approval;
    },
  };
}
