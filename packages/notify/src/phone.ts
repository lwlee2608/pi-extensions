import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { TelegramConnector } from "./config.ts";
import { sendTelegram, telegramCall, TelegramFailure } from "./connectors.ts";

export interface RemoteQuestion { question: string; options: string[]; answer(option: number): boolean }
interface Update { update_id?: unknown; callback_query?: { id?: unknown; data?: unknown; message?: { message_id?: unknown; chat?: { id?: unknown; username?: unknown } } } }

export const POLL_MS = 2_000;
// Confirming an offset drops every earlier update for all pollers of the bot, so other sessions get time to see their taps first.
export const SETTLE_MS = 30_000;
const MAX_QUESTION = 1_000;
const MAX_LABEL = 60;
const clean = (text: string, max: number) => {
  const line = Array.from(text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim());
  return line.length > max ? `${line.slice(0, max - 1).join("")}…` : line.join("");
};

function ownChat(connector: TelegramConnector, chat: { id?: unknown; username?: unknown } | undefined): boolean {
  return connector.chatId.startsWith("@") ? `@${chat?.username}`.toLowerCase() === connector.chatId.toLowerCase() : String(chat?.id) === connector.chatId;
}

export async function waitForTap(connector: TelegramConnector, nonce: string, messageId: number, options: number, signal: AbortSignal, clock = { now: Date.now, pollMs: POLL_MS }): Promise<{ option: number; id: string }> {
  const seen = new Map<number, number>();
  let offset: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    const updates = await telegramCall(connector, "getUpdates", offset === undefined ? {} : { offset }, signal).catch(error => {
      if (error instanceof TelegramFailure && error.permanent) throw error;
      return [];
    });
    let blocked = false;
    for (const update of Array.isArray(updates) ? updates as Update[] : []) {
      if (typeof update?.update_id !== "number") continue;
      const query = update.callback_query;
      const match = typeof query?.data === "string" ? /^([\w-]+):(\d+)$/.exec(query.data) : null;
      if (match?.[1] === nonce && typeof query?.id === "string" && query.message?.message_id === messageId && ownChat(connector, query.message.chat)) {
        const option = Number(match[2]);
        if (option < options) return { option, id: query.id };
      }
      const first = seen.get(update.update_id) ?? clock.now();
      seen.set(update.update_id, first);
      if (blocked || clock.now() - first < SETTLE_MS) blocked = true;
      else offset = update.update_id + 1;
    }
    await sleep(clock.pollMs, undefined, { signal });
  }
}

export async function askTelegram(connector: TelegramConnector, alert: string, prompt: RemoteQuestion, signal: AbortSignal, done: AbortSignal): Promise<void> {
  const nonce = randomBytes(8).toString("base64url");
  const text = `${alert}\n\n${clean(prompt.question, MAX_QUESTION)}`;
  const messageId = await sendTelegram(connector, text, signal, { nonce, labels: prompt.options.map(label => clean(label, MAX_LABEL)) });
  if (messageId === undefined) return;
  void (async () => {
    let footer = "Closed in Pi.";
    try {
      const tap = await waitForTap(connector, nonce, messageId, prompt.options.length, done);
      const accepted = prompt.answer(tap.option);
      if (accepted) footer = `✅ ${clean(prompt.options[tap.option], MAX_LABEL)}`;
      await telegramCall(connector, "answerCallbackQuery", { callback_query_id: tap.id, text: accepted ? "Sent to Pi." : "This question is already closed." }).catch(() => {});
    } catch (error) {
      if (error instanceof TelegramFailure) footer = "Buttons do not work with this bot. Answer in Pi.";
    }
    await telegramCall(connector, "editMessageText", { chat_id: connector.chatId, message_id: messageId, text: `${text}\n\n${footer}` }).catch(() => {});
  })();
}
