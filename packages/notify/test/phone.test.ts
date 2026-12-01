import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { SETTLE_MS, waitForTap, type RemoteQuestion } from "../src/phone.ts";

const connector = { type: "telegram", botToken: "123:fake-token", chatId: "-123" } as const;
const tap = (update_id: number, data: string, message_id = 7, chat = -123) =>
  ({ update_id, callback_query: { id: `cb${update_id}`, data, message: { message_id, chat: { id: chat } } } });

test("waitForTap ignores other nonces, chats, messages and options, and confirms only settled updates", async t => {
  let time = 0;
  const offsets: unknown[] = [];
  const pages = [
    [{ update_id: 1, message: { text: "hi" } }, tap(2, "other:0")],
    [tap(2, "other:0"), tap(3, "nonce:0", 7, -999), tap(4, "nonce:0", 8), tap(5, "nonce:5")],
    [tap(6, "nonce:1")],
  ];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /getUpdates$/);
    offsets.push(JSON.parse(options.body as string).offset);
    const page = pages.shift()!;
    time += SETTLE_MS;
    return new Response(JSON.stringify({ ok: true, result: page }));
  });
  const result = await waitForTap(connector, "nonce", 7, 2, new AbortController().signal, { now: () => time, pollMs: 0 });
  assert.deepEqual(result, { option: 1, id: "cb6" });
  assert.deepEqual(offsets, [undefined, undefined, 3]);

  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ ok: true, result: [
    { update_id: 1, callback_query: { id: "cb1", data: "nonce:0", message: { message_id: 7, chat: { id: -5, username: "teamchat" } } } },
  ] })));
  assert.deepEqual(await waitForTap({ ...connector, chatId: "@TeamChat" }, "nonce", 7, 2, new AbortController().signal), { option: 0, id: "cb1" });
});

test("waitForTap keeps polling through errors and stops on abort", async t => {
  let calls = 0;
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 3) controller.abort();
    throw new Error("network");
  });
  await assert.rejects(waitForTap(connector, "nonce", 7, 2, controller.signal, { now: Date.now, pollMs: 0 }));
  assert.equal(calls, 3);
});

test("waitForTap stops on a revoked token or a webhook, but not on a polling conflict", async t => {
  const reply = (status: number, description: string) => async () => new Response(JSON.stringify({ ok: false, description }), { status });
  for (const [status, description] of [[401, "Unauthorized"], [409, "Conflict: can't use getUpdates method while webhook is active"]] as const) {
    t.mock.method(globalThis, "fetch", reply(status, description));
    await assert.rejects(waitForTap(connector, "nonce", 7, 2, new AbortController().signal, { now: Date.now, pollMs: 0 }), /Telegram send failed/);
  }
  let calls = 0;
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 3) controller.abort();
    return new Response('{"ok":false,"description":"Conflict: terminated by other getUpdates request"}', { status: 409 });
  });
  await assert.rejects(waitForTap(connector, "nonce", 7, 2, controller.signal, { now: Date.now, pollMs: 0 }), /abort/i);
  assert.equal(calls, 3);
});

test("ask-user questions go to Telegram with buttons; a tap answers, closing in Pi removes the buttons", async t => {
  const root = await mkdtemp(join(tmpdir(), "notify-phone-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "pi-notify"));
  await writeFile(join(root, "pi-notify", "config.json"), JSON.stringify({ onPrompt: true, connectors: [connector, { type: "command", run: "true" }] }));
  const { default: extension } = await import("../src/index.ts");
  const bus = createEventBus();
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  let command!: (args: string, ctx: any) => Promise<void>;
  extension({ events: bus, on: (name: string, fn: any) => handlers.set(name, fn),
    registerCommand: (_name: string, def: any) => { command = def.handler; },
    registerTool: () => {}, getActiveTools: () => [], setActiveTools: () => {},
  } as any);
  const calls: { method: string; body: any }[] = [];
  let pick: number | undefined;
  let buttons: any[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(options.body as string);
    calls.push({ method, body });
    if (method === "sendMessage") { buttons = body.reply_markup?.inline_keyboard ?? []; return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })); }
    if (method === "getUpdates") return new Response(JSON.stringify({ ok: true, result: pick === undefined ? [] : [tap(10, buttons[pick][0].callback_data)] }));
    return new Response('{"ok":true,"result":true}');
  });
  const ctx = { mode: "tui", cwd: "/project", sessionManager: { getSessionName: () => "session" }, ui: { setStatus: () => {}, notify: () => {} } };
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setTimeout(resolve, 2)); };
  const answers: number[] = [];
  const prompt: RemoteQuestion = { question: "Which storage?\nPick one.", options: ["SQLite", "PostgreSQL"], answer: option => { answers.push(option); return true; } };

  t.after(() => handlers.get("session_shutdown")!({}, ctx));
  handlers.get("session_start")!({}, ctx);
  await command("on", ctx);
  handlers.get("agent_start")!({}, ctx);
  pick = 1;
  bus.emit("ask-user:open", prompt);
  handlers.get("ui_prompt_start")!({ title: "PRIVATE PROMPT" }, ctx);
  await flush();
  const send = calls.find(call => call.method === "sendMessage")!;
  assert.equal(send.body.text, "🔔 session · /project · waiting for input\n\nWhich storage?\nPick one.");
  const keyboard = send.body.reply_markup.inline_keyboard;
  assert.deepEqual(keyboard.map((row: any) => row[0].text), ["SQLite", "PostgreSQL"]);
  const nonce = keyboard[1][0].callback_data.split(":")[0];
  assert.deepEqual(answers, [1]);
  assert.deepEqual(calls.find(call => call.method === "answerCallbackQuery")!.body, { callback_query_id: "cb10", text: "Sent to Pi." });
  assert.equal(calls.find(call => call.method === "editMessageText")!.body.text, `${send.body.text}\n\n✅ PostgreSQL`);
  bus.emit("ask-user:close", prompt);

  calls.length = 0; pick = undefined;
  const second = { ...prompt };
  bus.emit("ask-user:open", second);
  handlers.get("ui_prompt_start")!({}, ctx);
  await flush();
  assert.notEqual(calls.find(call => call.method === "sendMessage")!.body.reply_markup.inline_keyboard[0][0].callback_data.split(":")[0], nonce);
  bus.emit("ask-user:close", second);
  await flush();
  assert.equal(calls.find(call => call.method === "editMessageText")!.body.text, `${send.body.text}\n\nClosed in Pi.`);
  assert.deepEqual(answers, [1]);

  calls.length = 0;
  handlers.get("ui_prompt_start")!({ title: "PRIVATE PROMPT" }, ctx);
  await flush();
  assert.deepEqual(calls.map(call => [call.method, call.body.text]), [["sendMessage", "🔔 session · /project · waiting for input"]]);
});
