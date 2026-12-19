import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { control } from "../src/control.ts";
import { commandLifetime, controlLifetime, type Command, type Receipt } from "../src/protocol.ts";

function fixture(mode: "normal" | "defer" | "delay" = "normal") {
  const events = new EventEmitter();
  const sent: string[] = [], receipts: Receipt[] = [], queued: string[] = [];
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
    return end?.({ message }, ctx)?.message.content ?? content;
  };
  const pi = {
    on(name: string, fn: () => void) { events.on(name, fn); return () => events.off(name, fn); },
    sendMessage(message: NonNullable<typeof steer>, options: unknown) {
      assert.deepEqual(options, { deliverAs: "steer" });
      assert(run && !run.signal.aborted);
      steer = message;
      queued.push(message.content);
    },
    sendUserMessage(value: string) {
      ticket = value;
      if (mode === "defer") return;
      const accepted = accept(value);
      assert.deepEqual(accepted, { action: "continue" });
      queued.push(value);
      if (mode === "delay") {
        release = AsyncLocalStorage.bind(() => { start(); return user(value); });
      } else {
        start();
        assert.equal(receipts.length, 0);
        sent.push(user(value));
      }
    },
  } as unknown as ExtensionAPI;
  const answers: unknown[] = [];
  const remote = control(pi, (_, receipt) => receipts.push(receipt), (id, value) => {
    if (id !== "open") return false;
    answers.push(value);
    return true;
  });
  const grant = { id: "grant", until: Date.now() + controlLifetime };
  remote.bind("share", grant);
  const execute = (action: Command["action"], change: Partial<Command> = {}) => remote.execute({
    id: crypto.randomUUID(), action, grant: grant.id, share: "share", run: remote.run, text: "message", issued: Date.now(), ...change,
  }, ctx);
  return { execute, start, settle, emit, user, sent, queued, receipts, answers, remote, grant, ctx, queue() { pending = true; },
    release() { return release!(); },
    deferred() { return accept(ticket!); },
    reload(reinstall = true) {
      remote.bind();
      events.removeAllListeners();
      if (reinstall) control(pi, (_, receipt) => receipts.push(receipt)).bind("share", grant);
    },
    deliver(change = {}, between = () => {}) {
      const message = { role: "custom", ...steer, ...change };
      emit("message_start", { message });
      between();
      return events.listeners("message_end")[0]({ message }, ctx)?.message.content ?? message.content;
    } };
}

test("only the corresponding started message confirms a submission; intercepted or competing input is uncertain", () => {
  const f = fixture();
  f.execute("prompt");
  assert.equal(f.receipts[0].status, "started");
  f.execute("steer");
  assert.deepEqual(f.sent, ["message"]);
  f.emit("turn_end", { outcome: "completed" });
  assert.equal(f.queued.length, 2);
  assert(f.queued.every(ticket => !ticket.includes("message")));
  assert.equal(f.receipts.length, 1);
  f.user("message");
  f.deliver({ details: "another steer" });
  assert.equal(f.receipts.length, 1);
  assert.equal(f.deliver(), "message");
  assert.equal(f.receipts[1].status, "started");
  const delayed = fixture("delay");
  delayed.execute("prompt", { text: "intercepted" });
  delayed.emit("input", { text: "intercepted", source: "interactive" });
  delayed.start();
  delayed.user("intercepted");
  assert.deepEqual(delayed.receipts.map(r => r.status), ["uncertain"]);
});

test("a deferred prompt without its async identity cannot disclose or execute phone text", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  for (const reason of ["settlement", "reload", "expired", "timeout"]) {
    const f = fixture("defer");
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
    const f = fixture("delay");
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

test("a reload without Remote can only resume an opaque prompt ticket", () => {
  const f = fixture("delay");
  f.execute("prompt", { text: "private request" });
  f.reload(false);
  assert.match(f.release(), /^\[pi-remote-prompt:[\w-]{36}\]$/);
  assert(!f.receipts.some(r => r.status === "started"));
});

test("a queued steer cannot deliver after revocation or expiry during compaction", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const reason of ["revoke", "expiry", "stale", "new run", "during delivery"]) {
    const f = fixture();
    f.start();
    f.execute("steer", { text: "private instructions" });
    f.emit("turn_end", { outcome: "completed" });
    assert.match(f.queued[0], /^\[pi-remote-prompt:[\w-]{36}\]$/);
    f.emit("session_before_compact");
    if (reason === "revoke") f.remote.bind();
    if (reason === "expiry") now = f.grant.until;
    if (reason === "stale") now += commandLifetime;
    if (reason === "new run") { f.settle(); f.start(); }
    f.emit("session_compact");
    assert.equal(f.deliver({}, () => { if (reason === "during delivery") f.remote.bind(); }), "[Remote steer cancelled]", reason);
    assert(!f.ctx.signal?.aborted);
    assert(!f.receipts.some(r => r.status === "started"));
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
    assert.deepEqual(f.queued, []);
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
    assert.deepEqual(f.queued, [], reason);
    assert.equal(f.receipts[0].status, "rejected", reason);
  }
});

test("only current Ask User responses can cross a blocking prompt, even after helper dispatch", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const response of [{ cancelled: true }, { answers: [{ selected: [1] }] }]) {
    const f = fixture();
    f.start();
    const data = { response, questionnaire: "open", text: undefined };
    f.execute("respond", data);
    f.emit("ui_prompt_start");
    f.execute("stop");
    f.execute("steer");
    f.execute("respond", { ...data, questionnaire: "previous" });
    f.execute("respond", { ...data, run: "previous" });
    f.execute("respond", { ...data, grant: "other" });
    f.execute("respond", { ...data, share: "other" });
    f.execute("respond", { ...data, issued: now - commandLifetime });
    now = f.grant.until;
    f.execute("respond", data);
    assert(!f.ctx.signal?.aborted);
    assert.deepEqual(f.answers, []);
    assert.equal(f.receipts.length, 9);
    assert(f.receipts.every(r => r.status === "rejected"));
    f.remote.bind("share", { id: "renewed", until: now + controlLifetime });
    f.execute("respond", data);
    assert.deepEqual(f.answers, []);
    f.execute("respond", { ...data, grant: "renewed" });
    assert.deepEqual(f.answers, [response]);
    assert.equal(f.receipts.at(-1)?.status, "accepted");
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
