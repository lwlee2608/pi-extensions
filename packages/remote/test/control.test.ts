import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { control } from "../src/control.ts";
import { commandLifetime, controlLifetime, type Command, type Receipt } from "../src/protocol.ts";

function fixture(defer = false) {
  const events = new EventEmitter();
  const sent: string[] = [], receipts: Receipt[] = [];
  let run: AbortController | undefined;
  let pending = false;
  let steer: { content: string; customType: string; details: string } | undefined;
  const ctx = {
    get signal() { return run?.signal; }, isIdle: () => !run,
    hasPendingMessages: () => pending,
    abort() { assert(!pending); run!.abort(); },
  } as ExtensionContext;
  const emit = (name: string, event = {}) => events.emit(name, event, ctx);
  const start = () => { run = new AbortController(); emit("agent_start"); };
  const settle = () => { emit("agent_end"); run = undefined; emit("agent_settled"); };
  let release: (() => string) | undefined;
  let ticket: string | undefined;
  const accept = (text: string) => events.listeners("input")[0]({ text, source: "extension" }, ctx);
  const user = (content: string) => {
    const message = { role: "user", content: [{ type: "text", text: content }] };
    emit("message_start", { message });
    const [end] = events.listeners("message_end");
    return end({ message }, ctx)?.message.content ?? content;
  };
  const pi = {
    on(name: string, fn: () => void) { events.on(name, fn); return () => events.off(name, fn); },
    sendMessage(message: NonNullable<typeof steer>, options: unknown) {
      assert.deepEqual(options, { deliverAs: "steer" });
      assert(run && !run.signal.aborted);
      steer = message;
      sent.push(message.content);
    },
    sendUserMessage(value: string) {
      ticket = value;
      if (defer) return;
      const { action, text } = accept(value);
      assert.equal(action, "transform");
      sent.push(text);
      if (text === "delayed") {
        release = AsyncLocalStorage.bind(() => { start(); return user(text); });
      } else if (text !== "intercepted") {
        start();
        assert.equal(receipts.length, 0);
        user(text);
      }
    },
  } as unknown as ExtensionAPI;
  const remote = control(pi, (_, receipt) => receipts.push(receipt));
  const grant = { id: "grant", until: Date.now() + controlLifetime };
  remote.bind("share", grant);
  const execute = (action: Command["action"], change: Partial<Command> = {}) => remote.execute({
    id: crypto.randomUUID(), action, grant: grant.id, share: "share", run: remote.run, text: "message", issued: Date.now(), ...change,
  }, ctx);
  return { execute, start, settle, emit, user, sent, receipts, remote, grant, ctx, queue() { pending = true; },
    release() { return release!(); },
    deferred() { return accept(ticket!); },
    reload() {
      remote.bind();
      events.removeAllListeners();
      control(pi, (_, receipt) => receipts.push(receipt)).bind("share", grant);
    },
    deliver(change = {}) { emit("message_start", { message: { role: "custom", ...steer, ...change } }); } };
}

test("only the corresponding started message confirms a submission; intercepted or competing input is uncertain", () => {
  const f = fixture();
  f.execute("prompt");
  assert.equal(f.receipts[0].status, "started");
  f.execute("steer");
  assert.deepEqual(f.sent, ["message"]);
  f.emit("turn_end", { outcome: "completed" });
  assert.equal(f.sent.length, 2);
  assert.equal(f.receipts.length, 1);
  f.user("message");
  f.deliver({ details: "another steer" });
  assert.equal(f.receipts.length, 1);
  f.deliver();
  assert.equal(f.receipts[1].status, "started");
  f.settle();
  f.execute("prompt", { text: "intercepted" });
  f.emit("input", { text: "intercepted", source: "interactive" });
  f.start();
  f.user("intercepted");
  assert.deepEqual(f.receipts.map(r => r.status), ["started", "started", "uncertain"]);
});

test("a deferred prompt without its async identity cannot disclose or execute phone text", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  for (const reason of ["settlement", "reload", "expired", "timeout"]) {
    const f = fixture(true);
    f.execute("prompt");
    if (reason === "reload") f.reload();
    if (reason === "expired") t.mock.timers.setTime(Date.now() + controlLifetime);
    if (reason === "timeout") t.mock.timers.tick(10000);
    assert.equal(f.deferred().action, "handled", reason);
    assert.equal(f.deferred().action, "handled", "ticket remains inert on replay");
    assert.equal(f.receipts.length, 1);
    assert.notEqual(f.receipts[0].status, "started");
    assert.deepEqual(f.sent, []);
    f.start();
    assert.equal(f.user("message"), "message");
    assert(!f.ctx.signal?.aborted);
  }
});

test("a delayed prompt cannot outlive its authorization, compete with desk input or abort later runs", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  for (const reason of ["logout", "grant", "stale", "timeout", "replacement", "desk", "queue", "reload"]) {
    const f = fixture();
    if (reason === "grant") f.grant.until = Date.now() + 1;
    f.execute("prompt", { text: "delayed" });
    if (reason === "logout" || reason === "queue") f.remote.bind();
    if (reason === "queue") f.queue();
    if (reason === "reload") f.reload();
    if (reason === "grant") t.mock.timers.tick(1);
    if (reason === "stale") t.mock.timers.setTime(Date.now() + commandLifetime);
    if (reason === "timeout") t.mock.timers.tick(10000);
    if (reason === "replacement") f.remote.bind("share", { ...f.grant, id: "replacement" });
    if (reason === "desk") {
      f.emit("input", { source: "interactive", text: "delayed" });
      f.start();
      assert.equal(f.user("delayed"), "delayed");
      assert(!f.ctx.signal?.aborted);
      f.settle();
    }
    assert.equal(f.release(), "[Remote prompt cancelled]", reason);
    assert.equal(f.ctx.signal?.aborted, reason !== "queue", reason);
    assert.equal(f.ctx.hasPendingMessages(), reason === "queue");
    assert.equal(f.receipts.length, 1);
    assert.notEqual(f.receipts[0].status, "started");
    f.settle();
    f.start();
    assert.equal(f.user("delayed"), "delayed");
    assert(!f.ctx.signal?.aborted);
  }
});

test("steers expire at the original deadline with or without a turn boundary", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  for (const delayedTimer of [true, false]) {
    const f = fixture();
    f.start();
    f.execute("steer", { issued: Date.now() - commandLifetime + 50 });
    if (delayedTimer) t.mock.timers.setTime(Date.now() + 50);
    else t.mock.timers.tick(50);
    assert.equal(f.receipts.length, delayedTimer ? 0 : 1);
    f.emit("turn_end", { outcome: "completed" });
    t.mock.timers.tick(commandLifetime);
    assert.deepEqual(f.sent, []);
    assert.equal(f.receipts.length, 1);
    assert.equal(f.receipts[0].status, "rejected");
    assert.match(f.receipts[0].reason!, /expired/);
  }
});

test("steering rechecks permission, queue and run before handing text to Pi", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const reason of ["expiry", "renewal", "unshare", "settled", "queue", "compaction", "dialog"]) {
    const f = fixture();
    f.start();
    f.execute("steer");
    assert.equal(f.receipts.length, 0);
    if (reason === "expiry") now += controlLifetime;
    if (reason === "renewal") f.remote.bind("share", { ...f.grant, id: "new" });
    if (reason === "unshare") f.remote.bind();
    if (reason === "settled") { f.settle(); f.start(); }
    if (reason === "queue") f.queue();
    if (reason === "compaction") f.emit("session_before_compact");
    if (reason === "dialog") f.emit("ui_prompt_start");
    f.emit("turn_end", { outcome: "completed" });
    assert.deepEqual(f.sent, [], reason);
    assert.equal(f.receipts[0].status, "rejected", reason);
  }
});

test("stop cannot touch another run, an expired share, queued input or a compaction queue", () => {
  const f = fixture();
  f.start();
  const previous = f.remote.run;
  f.settle();
  f.start();
  f.execute("stop", { run: previous });
  f.execute("stop", { grant: "other" });
  f.execute("stop", { share: "other" });
  f.execute("stop", { issued: Date.now() - 30000 });
  f.emit("session_before_compact");
  f.execute("stop");
  f.emit("session_compact");
  f.queue();
  f.execute("stop");
  assert.equal(f.ctx.signal?.aborted, false);
  assert.equal(f.receipts.length, 6);
  assert(f.receipts.every(r => r.status === "rejected"));
  const clean = fixture();
  clean.start();
  clean.execute("stop");
  assert(clean.ctx.signal?.aborted);
  assert(!clean.receipts.length);
  clean.settle();
  assert.equal(clean.receipts[0].status, "stopped");
});
