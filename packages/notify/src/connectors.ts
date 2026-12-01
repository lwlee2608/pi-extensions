import { spawn } from "node:child_process";
import type { CommandConnector, TelegramConnector } from "./config.ts";

export const SEND_TIMEOUT_MS = 10_000;

export function sendCommand(connector: CommandConnector, text: string, signal?: AbortSignal, cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failure = () => new Error("Command send failed (process error or timeout).");
    if (signal?.aborted) { reject(failure()); return; }
    const child = spawn(connector.run, {
      shell: true, cwd, env: { ...process.env, PI_NOTIFY_TEXT: text },
      stdio: "ignore", detached: process.platform !== "win32",
    });
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (error) reject(error); else resolve();
    };
    const cancel = () => {
      // Kill the shell's process group too; do not wait indefinitely for an exit event.
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* Process may already have exited. */ }
      child.unref();
      finish(failure());
    };
    const timer = setTimeout(cancel, SEND_TIMEOUT_MS);
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", () => finish(failure()));
    child.once("exit", code => finish(code === 0 ? undefined : failure()));
  });
}

export interface Keyboard { nonce: string; labels: string[] }

export class TelegramFailure extends Error {
  readonly permanent: boolean;
  constructor(permanent = false) {
    super("Telegram send failed (request rejected, network error, or timeout).");
    this.permanent = permanent;
  }
}

export async function telegramCall(connector: TelegramConnector, method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS);
  let response: Response;
  let reply: { ok?: unknown; result?: unknown; description?: unknown } | null;
  try {
    response = await fetch(`https://api.telegram.org/bot${connector.botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    reply = await response.json() as typeof reply;
  } catch {
    // Fetch errors can contain the bot token.
    throw new TelegramFailure();
  }
  if (response.ok && reply?.ok === true) return reply.result;
  const webhook = response.status === 409 && typeof reply?.description === "string" && /webhook/i.test(reply.description);
  throw new TelegramFailure(response.status === 401 || response.status === 404 || webhook);
}

export async function sendTelegram(connector: TelegramConnector, text: string, signal?: AbortSignal, keyboard?: Keyboard): Promise<number | undefined> {
  const markup = keyboard && { reply_markup: { inline_keyboard: keyboard.labels.map((label, index) => [{ text: label, callback_data: `${keyboard.nonce}:${index}` }]) } };
  const message = await telegramCall(connector, "sendMessage", { chat_id: connector.chatId, text, ...markup }, signal) as { message_id?: unknown } | undefined;
  return typeof message?.message_id === "number" ? message.message_id : undefined;
}

export interface TelegramChat { id: string; name: string }

const UPDATES_PAGE = 100;

function chatName(chat: Record<string, unknown>): string {
  const person = [chat.first_name, chat.last_name].filter(part => typeof part === "string").join(" ");
  const name = typeof chat.title === "string" ? chat.title : person || "Chat";
  return typeof chat.username === "string" ? `${name} (@${chat.username})` : name;
}

export class TelegramTokenRejected extends Error {
  constructor() { super("Telegram did not accept this bot token. Copy the whole token from BotFather."); }
}

async function telegramApi(botToken: string, method: string, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS);
  let status: number;
  let body: unknown;
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    status = response.status;
    body = await response.json();
  } catch {
    throw new Error("Cannot reach Telegram. Check your internet connection and try again.");
  }
  const reply = body as { ok?: unknown; result?: unknown } | null;
  if (reply?.ok === true) return reply.result;
  if (status === 401 || status === 404) throw new TelegramTokenRejected();
  if (status === 409) throw new Error("Setup cannot read this bot's messages because another app receives them. Type the chat ID instead.");
  throw new Error("Telegram did not answer. Try again.");
}

export async function telegramBot(botToken: string, signal?: AbortSignal): Promise<string | undefined> {
  const bot = await telegramApi(botToken, "getMe", signal) as { username?: unknown } | null;
  return typeof bot?.username === "string" ? bot.username : undefined;
}

export async function telegramChats(botToken: string, signal?: AbortSignal): Promise<{ chats: TelegramChat[]; partial: boolean }> {
  const updates = await telegramApi(botToken, "getUpdates", signal);
  if (!Array.isArray(updates)) throw new Error("Telegram did not answer. Try again.");
  const chats = new Map<string, string>();
  for (const update of updates.reverse()) {
    for (const value of Object.values(update ?? {})) {
      const chat = (value as { chat?: Record<string, unknown> } | null)?.chat;
      if (typeof chat?.id === "number" && !chats.has(String(chat.id))) chats.set(String(chat.id), chatName(chat));
    }
  }
  return { chats: [...chats].map(([id, name]) => ({ id, name })), partial: updates.length >= UPDATES_PAGE };
}
