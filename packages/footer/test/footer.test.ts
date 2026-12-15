import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { formatDuration, renderFooter, summarize, type FooterSnapshot } from "../src/footer.ts";

const snapshot: FooterSnapshot = {
  name: "My session", model: "Opus", thinking: "high",
  context: { tokens: 280000, contextWindow: 700000, percent: 40 },
  totals: { cost: 17.37, cached: 23304400, fresh: 475600 }, cacheExpires: 300000,
  elapsed: 19000, statuses: [],
};

function plain(data = snapshot, now = 0): string[] {
  return renderFooter(data, 200, now).map(stripTerminalSequences);
}

test("matches the two statusline rows, including warm and cold cache states", () => {
  assert.deepEqual(plain(), [
    "My session • Opus [high] • $17.37 (98% cached, 475.6k new)",
    "[━━━━━━━━━━━━━━━━━━] 40%  280k / 700k tokens • 󰔟 19s • 󰈸 5m00s",
  ]);
  assert.match(plain(snapshot, 299999)[1], /󰈸 1s$/);
  assert.match(plain(snapshot, 300000)[1], /󰜗 cold$/);
  const [head, line] = renderFooter(snapshot, 200, 0);
  assert.ok(head.includes("\x1b[38;5;180mOpus"));
  assert.ok(head.includes("\x1b[38;5;255m[high]"));
  assert.ok(line.includes("\x1b[38;5;221m━━━━━━━\x1b[38;5;238m━━━━━━━━━━━"));
  assert.ok(line.includes("\x1b[38;5;208m󰈸"));
  assert.ok(renderFooter(snapshot, 200, 300000)[1].includes("\x1b[38;5;51m󰜗 cold"));
});

test("links only the PR label and fits narrow terminals with or without a session name", () => {
  const pr = { number: 98, url: "https://github.com/org/project/pull/98" };
  const data = { ...snapshot, pr };
  assert.match(plain(data)[0], /^My session PR #98 • Opus/);
  assert.match(plain({ ...data, name: undefined })[0], /^PR #98 • Opus/);
  const [head] = renderFooter(data, 100);
  assert.ok(head.includes("\x1b[38;5;245mPR\x1b[0m"));
  assert.ok(head.includes("\x1b[38;5;117m#98\x1b[0m"));
  assert.ok(head.includes(`\x1b]8;;${pr.url}\x1b\\`));
  assert.ok(head.indexOf("\x1b]8;;\x1b\\") < head.indexOf("Opus"));
  for (let width = 1; width < 30; width++) {
    assert.ok(visibleWidth(renderFooter(data, width)[0]) <= width);
  }
});

test("colors by absolute tokens, rounds context to k, and caps only the bar", () => {
  const at = (tokens: number) => renderFooter({
    ...snapshot, context: { tokens, contextWindow: 1000000, percent: tokens / 10000 },
  }, 200)[1];
  assert.ok(at(199999).includes("\x1b[38;5;114m20%"));
  assert.ok(at(200000).includes("\x1b[38;5;221m20%"));
  assert.ok(at(500000).includes("\x1b[38;5;221m50%"));
  assert.ok(at(500001).includes("\x1b[38;5;167m50%"));
  assert.match(stripTerminalSequences(at(1200500)), /^\[━{18}\] 120%  1201k \/ 1000k tokens/);
});

test("omits unavailable fields and shows cache stats only for nonempty input", () => {
  const empty = { model: "Opus", thinking: "", totals: summarize([]), statuses: [] };
  assert.deepEqual(plain(empty), ["Opus • $0.00"]);
  const context = { tokens: null, percent: null, contextWindow: 700000 };
  assert.deepEqual(plain({ ...empty, context, elapsed: 0 }), ["Opus • $0.00", "󰔟 0s"]);
  assert.match(plain({ ...empty, context: { ...context, percent: 20 } })[1], /^\[━{18}\] 20%$/);
  const fresh = (fresh: number) => plain({ ...empty, totals: { ...empty.totals, fresh } })[0];
  assert.equal(fresh(999), "Opus • $0.00 (0% cached, 999 new)");
  assert.match(fresh(1000), /1\.0k new/);
  assert.match(fresh(12345600), /12345\.6k new/);
});

test("lines fit narrow terminals, Unicode, and ANSI statuses", () => {
  const data = { ...snapshot, model: "模型 🤖", name: "\x1b[31m项目\nname", statuses: ["\x1b[32mready\x1b[0m", "a\nb\tc"] };
  for (const width of [0, 1, 2, 10, 40, 80, 120, 200]) {
    const lines = renderFooter(data, width);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width);
      assert.doesNotMatch(line, /[\n\r\t]|\x1b\[31m/);
    }
  }
  assert.match(plain(data)[1], / • ready • a b c$/);
});

const usage = { input: 10, output: 20, cacheRead: 80, cacheWrite: 10, cost: { total: 0.25 } };
const timestamp = (seconds: number) => new Date(seconds * 1000).toISOString();

test("counts all billable entries but only assistant replies advance the run timer", () => {
  const entries = [
    { type: "message", timestamp: timestamp(5), message: { role: "user" } },
    { type: "message", timestamp: timestamp(25), message: { role: "assistant", timestamp: 6000, usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "usage", usage }, { type: "compaction", usage }, { type: "branch_summary", usage },
    { type: "message", message: { role: "toolResult" } }, { type: "compaction" }, { type: "custom" },
  ] as unknown as SessionEntry[];
  assert.deepEqual(summarize(entries), { cost: 1.25, cached: 400, fresh: 100, elapsed: 20000, cacheStart: 6000, reportedTtl: undefined });
  assert.equal(summarize([...entries, entries[0]]).elapsed, undefined);
});

test("tracks one-hour writes through cache hits and refreshes until a short write", () => {
  const entries = [
    { type: "message", timestamp: timestamp(0), message: { role: "assistant", usage: { ...usage, cacheWrite1h: 10 } } },
    { type: "message", timestamp: timestamp(10), message: { role: "assistant", usage: { ...usage, cacheWrite: 0 } } },
    { type: "usage", timestamp: timestamp(20), kind: "cache_warm", usage: { ...usage, cacheWrite: 0 } },
    { type: "message", timestamp: timestamp(30), message: { role: "assistant", usage: { ...usage, cacheWrite1h: 0 } } },
  ] as unknown as SessionEntry[];
  assert.equal(summarize(entries.slice(0, 2)).reportedTtl, 3600);
  assert.equal(summarize(entries.slice(0, 3)).reportedTtl, 3600);
  assert.equal(summarize(entries).reportedTtl, 300);
});

test("a late response does not undo a cache refresh during the stream", () => {
  const entries = [
    { type: "message", timestamp: timestamp(0), message: { role: "user" } },
    { type: "usage", timestamp: timestamp(270), kind: "cache_warm", usage },
    { type: "message", timestamp: timestamp(310), message: { role: "assistant", timestamp: 0, usage } },
  ] as unknown as SessionEntry[];
  assert.deepEqual(summarize(entries), { cost: 0.5, cached: 160, fresh: 40, elapsed: 310000, cacheStart: 270000, reportedTtl: undefined });
});

test("the active model controls the cache countdown, not the branch totals", () => {
  const active = { provider: "anthropic", id: "b" };
  const entries = [
    { type: "message", message: { role: "assistant", provider: "anthropic", model: "a", timestamp: 0,
      usage: { ...usage, cacheWrite1h: 10 } } },
    { type: "message", message: { role: "assistant", provider: "anthropic", model: "b", timestamp: 10000,
      usage: { ...usage, cacheWrite: 0 } } },
  ] as unknown as SessionEntry[];
  assert.equal(summarize(entries.slice(0, 1), active).cacheStart, undefined);
  assert.deepEqual(summarize(entries, active), { cost: 0.5, cached: 160, fresh: 30, cacheStart: 10000 });
});

test("formats durations with zero-padded remainders", () => {
  assert.deepEqual([0, 19999, 61000, 3661000].map(formatDuration), ["0s", "19s", "1m01s", "1h01m"]);
});
