import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Questionnaire } from "./conversation.ts";
import { send } from "./local.ts";

interface Form {
  questions: Questionnaire["questions"];
  respond(response: unknown): boolean;
}

export const warning = "This replaces any existing approval. Answers and prompts can use Pi’s tools to read and change files and run commands on this computer.";

export function questions(pi: ExtensionAPI, shared: () => Socket | undefined, changed: () => void) {
  let pending: { form: Form; view: Questionnaire; closed: AbortController } | undefined;
  let approving = false;
  const open = pi.events.on("ask-user:questionnaire:open", data => {
    if (!shared()) return;
    const form = data as Form;
    pending?.closed.abort();
    pending = { form, view: { id: randomUUID(), questions: form.questions }, closed: new AbortController() };
    changed();
  });
  function clear() {
    pending?.closed.abort();
    pending = undefined;
    changed();
  }
  const close = pi.events.on("ask-user:questionnaire:close", data => { if (data === pending?.form) clear(); });
  pi.on("session_shutdown", () => { open(); close(); clear(); });

  // Ask User replaces the editor, so /remote control can't be typed. Never
  // replace the questionnaire with an inline selector or treat Enter as consent.
  pi.on("session_start", (_, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.onTerminalInput(data => {
      const socket = shared();
      if (socket && pending && matchesKey(data, "f6")) {
        if (!approving) send(socket, { type: "controllers", questionnaire: pending.view.id });
        return { consume: true };
      }
    });
  });
  return {
    clear,
    get view() { return pending?.view; },
    respond(id: string, response: unknown) {
      return pending?.view.id === id && pending.form.respond(response);
    },
    async approve(ctx: ExtensionContext, id: string, phones: string[], signal: AbortSignal) {
      if (!pending || pending.view.id !== id || approving) return;
      const active = AbortSignal.any([pending.closed.signal, signal]);
      approving = true;
      let cancel: (() => void) | undefined;
      try {
        let index = 0, visible = false;
        const choice = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
          cancel = () => done(undefined);
          active.addEventListener("abort", cancel, { once: true });
          return {
            invalidate() {},
            render(width) {
              const lines = [theme.bold("Allow control of this terminal for 12 hours?"), phones[index], warning,
                "↑/↓ choose phone · F7 approve · Esc back"].flatMap(line => wrapTextWithAnsi(line, width));
              visible = lines.length <= tui.terminal.rows;
              return visible ? lines : wrapTextWithAnsi("Enlarge terminal or press Esc.", width);
            },
            handleInput(data) {
              if (keys.matches(data, "tui.select.cancel")) return done(undefined);
              if (visible && matchesKey(data, "f7")) return done(phones[index]);
              if (keys.matches(data, "tui.select.up")) index = (index + phones.length - 1) % phones.length;
              else if (keys.matches(data, "tui.select.down")) index = (index + 1) % phones.length;
              else return;
              visible = false;
              tui.requestRender();
            },
          };
        }, { overlay: true, overlayOptions: { width: "90%" } });
        if (!active.aborted) return choice;
      } finally {
        if (cancel) active.removeEventListener("abort", cancel);
        approving = false;
      }
    },
  };
}
