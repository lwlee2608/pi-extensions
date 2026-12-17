import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { addSample, estimate, requestPairs, type Evidence } from "../src/cache.ts";
import { openCache } from "../src/cache-store.ts";
import extension from "../src/index.ts";

const minute = 60_000;
const month = 30 * 24 * 60 * minute;
const model = { provider: "proxy", id: "test" };
function reply(timestamp: number, cacheRead = 800, cacheWrite1h?: number) {
  const cacheWrite = cacheWrite1h === undefined ? 0 : 100;
  return {
    role: "assistant", timestamp, provider: model.provider, model: model.id, stopReason: "stop",
    usage: { input: 1000 - cacheRead - cacheWrite, cacheRead, cacheWrite, cacheWrite1h, cost: { total: 0 } },
  } as Extract<MessageEndEvent["message"], { role: "assistant" }>;
}

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "footer-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("only comparable requests produce evidence", () => {
  const pairs = requestPairs();
  assert.equal(pairs.observe(reply(0, 0)), undefined);
  assert.equal(pairs.observe(reply(10 * minute, 0)), undefined);
  assert.equal(pairs.observe(reply(20 * minute, 1)), undefined);
  assert.equal(pairs.observe(reply(30 * minute, 0)), undefined);
  assert.equal(pairs.observe(reply(30 * minute + 1000)), undefined);
  assert.equal(pairs.observe(reply(40 * minute + 1000, 0)), -600);
  assert.equal(pairs.observe(reply(50 * minute + 1000)), 600);
  for (const stopReason of ["error", "aborted"] as const) {
    assert.equal(pairs.observe({ ...reply(51 * minute), stopReason }), undefined);
    assert.equal(pairs.observe(reply(61 * minute)), undefined);
  }
  assert.equal(pairs.observe(reply(71 * minute, 800, 0)), undefined);
  assert.equal(pairs.observe(reply(81 * minute)), undefined);
  pairs.reset();
  assert.equal(pairs.observe(reply(91 * minute)), undefined);
});

function learn(...samples: number[]) {
  return samples.reduce<Evidence>((s, seconds, at) => addSample(s, { seconds, at }, 0), { samples: [] });
}

test("one hit beyond five minutes suggests one hour until misses agree", () => {
  assert.equal(estimate(learn(300), 300), undefined);
  assert.equal(estimate(learn(301), 300), 3600);
  assert.equal(estimate(learn(301), 3600), undefined);
  assert.equal(estimate(learn(887, 1119, 391, 360, 375, 2814, 1493), 300), 3600);
  assert.equal(estimate(learn(600, -1800), 300), 3600);
  assert.equal(estimate(learn(600, -1800, -2400), 300), 3600);
  const provisional = learn(600, -1800, -1920);
  assert.equal(estimate(provisional, 300), 1800);
  assert.equal(provisional.until, undefined);
  assert.equal(estimate(addSample(provisional, { seconds: 2100, at: 3 }, 0), 300), 3600);
  assert.equal(estimate(learn(600, -1800, -1920, -2700, -2760), 300), 1800);
  assert.equal(estimate({ ...learn(600, -2700, -2760), ttl: 1800, until: 0 }, 300), 1800);
});

test("contradictions prevent a pause and evidence stays bounded", () => {
  assert.equal(learn(600, 600, -300, -900, -900).until, undefined);
  assert.equal(learn(3600, 3600).until, month);
  assert.equal(learn(600, 720, -840).until, undefined);
  assert.equal(learn(600, 720, -840, -900).until, month);
  assert.equal(learn(1560, 1620, -1680, -1740).until, month);
  assert.equal(learn(...Array(100).fill(600)).samples.length, 2);
});

test("misses cannot erase hits or revive an expiry disproved by a later hit", () => {
  const minutes = (...values: number[]) => learn(...values.map(n => n * 60));
  const revised = minutes(27, -30, -32, 35, 28, -36, -37, -36, -37);
  assert.equal(estimate(revised, 300), 35 * 60);
  assert.equal(revised.until, undefined);
  assert.equal(estimate(minutes(31, -32, -33, -32, -33), 300), 30 * 60);
});

test("a repeated confirmation extends the pause only for the same TTL", () => {
  const prior = { ttl: 3600, until: month, samples: [] };
  const recheck = (...values: number[]) => values.reduce<Evidence>((state, seconds, i) =>
    addSample(state, { seconds, at: month + i }, month + i), prior);
  const misses = recheck(-600, -660);
  assert.equal(estimate(misses, 300), 600);
  assert.equal(estimate(learn(-600, -660), 300), undefined);
  assert.equal(recheck(3600, 3600).until, month + 1 + 3 * month);
  assert.deepEqual(recheck(600, 720, -840, -900), { ttl: 600, until: month + 3 + month, samples: [] });
});

test("running sessions share revised estimates without losing their own samples", async t => {
  const root = await scratch(t);
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const writer = await openCache(root, model, false);
  const reader = await openCache(root, model, false);
  await reader.observe(reply(0));
  await reader.observe(reply(5 * minute));
  await writer.observe(reply(0));
  await writer.observe(reply(10 * minute));
  t.mock.timers.tick(10 * minute);
  await reader.observe(reply(Date.now(), 1));
  assert.equal(reader.ttl, 3600);
  await writer.observe(reply(40 * minute, 0));
  await writer.observe(reply(72 * minute, 0));
  t.mock.timers.tick(62 * minute);
  await reader.observe(reply(Date.now(), 1));
  assert.equal(reader.ttl, 1800);
  await reader.flush();
  const path = join(root, (await readdir(root))[0]);
  assert.ok(JSON.parse(await readFile(path, "utf8")).samples.some((s: { seconds: number }) => s.seconds === 300));
});

test("failed writes retain evidence across refreshes and retry on recovery", async t => {
  const root = join(await scratch(t), "blocked");
  await writeFile(root, "not a directory");
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const session = await openCache(root, model, false);
  await session.observe(reply(0));
  for (const gap of [10, 30, 32]) {
    t.mock.timers.tick(gap * minute);
    await session.observe(reply(Date.now(), gap === 10 ? 800 : 0));
  }
  assert.equal(session.ttl, 1800);
  await rm(root);
  await session.flush();
  assert.equal((await openCache(root, model, false)).ttl, 1800);
});

test("older footer records retain their order across upgrades and restarts", async t => {
  const root = await scratch(t);
  const a = await openCache(root, model, false);
  await a.observe(reply(0));
  await a.observe(reply(10 * minute));
  const path = join(root, (await readdir(root))[0]);
  await writeFile(path, JSON.stringify({ samples: [600, -1800, -1920, 2100] }));
  const b = await openCache(root, model, false);
  assert.equal(b.ttl, 3600);
  await b.observe(reply(0));
  await b.observe(reply(minute));
  await b.observe(reply(31 * minute, 0));
  assert.equal((await openCache(root, model, false)).ttl, 3600);
});

test("a hit in another session invalidates an earlier miss before the next miss", async t => {
  const root = await scratch(t);
  const a = await openCache(root, model, false);
  await a.observe(reply(0));
  await a.observe(reply(10 * minute));
  const b = await openCache(root, model, false);
  await b.observe(reply(10 * minute));
  // The earlier miss finishes after the later hit.
  await b.observe(reply(45 * minute));
  await a.observe(reply(40 * minute, 0));
  await a.observe(reply(72 * minute, 0));
  assert.equal(a.ttl, 3600);
  assert.equal((await openCache(root, model, false)).ttl, 3600);
});

test("sessions merge evidence, reject stale updates and isolate keys", async t => {
  const root = await scratch(t);
  const a = await openCache(root, model, false);
  const b = await openCache(root, model, false);
  const stale = await openCache(root, model, false);
  const idle = await openCache(root, model, false);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const session of [a, b, stale]) await session.observe(reply(0));
  await a.observe(reply(60 * minute));
  await b.observe(reply(60 * minute));
  await a.observe(reply(120 * minute));
  await Promise.all([a.flush(), b.flush()]);
  await stale.observe(reply(10 * minute));
  await stale.flush();
  assert.equal(stale.ttl, 3600);
  t.mock.timers.tick(5 * minute);
  await idle.observe(reply(Date.now()));
  assert.equal(idle.ttl, 3600);
  assert.equal((await openCache(root, model, false)).ttl, 3600);
  assert.equal((await openCache(root, { ...model, id: "other" }, false)).ttl, undefined);
  assert.equal((await openCache(root, { ...model, provider: "other" }, false)).ttl, undefined);
  assert.equal((await openCache(root, model, true)).ttl, undefined);
  t.mock.timers.tick(month);
  for (const session of [a, b]) {
    await session.observe(reply(Date.now()));
    await session.flush();
  }
  const path = join(root, (await readdir(root))[0]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).samples, []);
});

test("footer replay: learn, restart, pause for 30 days, then revalidate", async t => {
  const root = await scratch(t);
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: root, PI_CACHE_RETENTION: "short" };
  t.after(() => { process.env = env; });
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const branch: unknown[] = [];
  let scans = 0;
  const handlers = new Map<string, (data: unknown, context: unknown) => unknown>();
  let footer!: { render(width: number): string[] };
  const ctx = {
    signal: undefined as AbortSignal | undefined, mode: "tui", model, isIdle: () => true, isProjectTrusted: () => false, getContextUsage: () => undefined,
    ui: { setFooter(factory: any) {
      footer = factory({ requestRender() {} }, {}, { getExtensionStatuses: () => new Map() });
    } },
    sessionManager: {
      getLeafId: () => String(branch.length), getSessionName: () => "Test",
      getBranch: () => { scans++; return branch; },
    },
  };
  const emit = (type: string, data = {}) => handlers.get(type)!({ type, ...data }, ctx);
  const line = () => stripTerminalSequences(footer.render(200)[1]);
  function start() {
    extension({ on: (type: string, fn: any) => handlers.set(type, fn), getThinkingLevel: () => "" } as unknown as ExtensionAPI);
    return emit("session_start");
  }
  async function request(gap: number, read = 800, tier?: number) {
    t.mock.timers.tick(gap * minute);
    const message = reply(Date.now(), read, tier);
    branch.push({ type: "message", message, timestamp: new Date().toISOString() });
    await emit("message_end", { message });
    await emit("agent_end");
  }
  await start();
  assert.equal(handlers.has("turn_end"), false);
  await request(0);
  for (const event of ["session_tree", "session_compact", "cache_warming_decision"]) {
    await emit(event);
    await request(60);
  }
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60 * minute);
    const controller = new AbortController();
    ctx.signal = controller.signal;
    await emit("message_end", { message: reply(Date.now()) });
    controller.abort();
    await emit("agent_end");
    ctx.signal = undefined;
    await request(1);
  }
  assert.match(line(), / 5m00s$/);
  await request(25);
  assert.match(line(), / ~1h00m$/);
  await request(26);
  await request(30, 0);
  assert.match(line(), / ~1h00m$/);
  await request(30, 0);
  assert.match(line(), / ~30m00s$/);
  const learned = Date.now();
  await emit("session_shutdown");
  const dir = join(root, "pi-footer", "cache-ttl");
  const path = join(dir, (await readdir(dir))[0]);
  const before = await stat(path);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved, { samples: [], ttl: 1800, until: learned + month });
  const ready = start();
  assert.match(line(), / 5m00s$/);
  const startScans = scans;
  await ready;
  assert.match(line(), / ~30m00s$/);
  assert.equal(scans, startScans);
  t.diagnostic(`Restart: ${line()}`);
  for (let i = 0; i < 4; i++) await request(60);
  await request(0, 800, 100);
  await request(1);
  assert.match(line(), / 1h00m$/);
  await request(1, 0);
  assert.match(line(), / ~30m00s$/);
  t.mock.timers.setTime(learned + month - 1);
  await request(0);
  assert.equal((await stat(path)).ino, before.ino);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
  t.diagnostic("30-day pause: no new samples or writes");
  t.mock.timers.tick(1);
  await request(0);
  for (let i = 0; i < 3; i++) await request(10);
  assert.match(line(), / ~30m00s$/);
  for (let i = 0; i < 3; i++) await request(15, 0);
  assert.match(line(), / ~15m00s$/);
  t.diagnostic(`Revalidated: ${line()}`);
  t.mock.timers.tick(15 * minute);
  assert.match(line(), / cold$/);
  await request(0, 800, 0);
  assert.match(line(), / 5m00s$/);
  await emit("session_shutdown");
});
