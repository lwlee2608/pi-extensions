import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { control } from "../src/control.ts";
import { controlLifetime, type Command, type Receipt } from "../src/protocol.ts";

function fixture() {
  const events = new EventEmitter();
  const sent: string[] = [], receipts: Receipt[] = [];
  let run: AbortController | undefined;
  let pending = false;
  const ctx = {
    get signal() { return run?.signal; }, isIdle: () => !run,
    hasPendingMessages: () => pending,
    abort() { assert(!pending); run!.abort(); },
  } as ExtensionContext;
  const emit = (name: string, event = {}) => events.emit(name, event, ctx);
  const start = () => { run = new AbortController(); emit("agent_start"); };
  const settle = () => { emit("agent_end"); run = undefined; emit("agent_settled"); };
  const user = (content: string) => emit("message_start", { message: { role: "user", content: [{ type: "text", text: content }] } });
  const pi = {
    on(name: string, fn: () => void) { events.on(name, fn); return () => events.off(name, fn); },
    sendUserMessage(text: string, options?: { deliverAs: string }) {
      sent.push(text);
      emit("input", { text, source: "extension", streamingBehavior: options?.deliverAs });
      if (!options && text !== "intercepted") {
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
  return { execute, start, settle, emit, user, sent, receipts, remote, grant, ctx, queue() { pending = true; } };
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
  f.user("other");
  f.user("message");
  assert.equal(f.receipts[1].status, "uncertain");
  f.settle();
  f.execute("prompt", { text: "intercepted" });
  f.emit("input", { text: "intercepted", source: "interactive" });
  f.start();
  f.user("intercepted");
  assert.deepEqual(f.receipts.map(r => r.status), ["started", "uncertain", "uncertain"]);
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
