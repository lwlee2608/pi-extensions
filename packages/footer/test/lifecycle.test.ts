import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import extension from "../src/index.ts";

test("TUI follows session state, keeps the cache clock live while idle, and stops at expiry", t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  t.mock.method(performance, "now", () => Date.now());
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  let thinking = "high";
  extension({
    on: (name: string, handler: any) => handlers.set(name, handler),
    getThinkingLevel: () => thinking,
  } as unknown as ExtensionAPI);
  let footer: { render: (width: number) => string[]; dispose: () => void } | undefined;
  let renders = 0, scans = 0;
  let leaf = "a", name: string | undefined;
  const statuses = new Map<string, string>();
  const ctx = {
    mode: "rpc", model: { provider: "velocirouter", name: "OpenAI: Model A", id: "model-a", promptCache: { short: 3, long: 3 } },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: 0.5 }),
    sessionManager: {
      getLeafId: () => leaf,
      getSessionName: () => name,
      getBranch: () => {
        scans++;
        if (leaf === "a") return [];
        return [
          { type: "message", timestamp: new Date(0).toISOString(), message: { role: "user" } },
          { type: "message", timestamp: new Date(19000).toISOString(), message: {
            role: "assistant", provider: "anthropic", model: "model-b", usage: { input: 100, cacheRead: 100, cacheWrite: 0, cost: { total: 2 } },
          } },
        ];
      },
    },
    ui: {
      setFooter: (factory: any) => {
        footer?.dispose();
        footer = factory({ requestRender: () => { renders++; } }, {}, { getExtensionStatuses: () => statuses });
      },
    },
  };
  const emit = (name: string) => handlers.get(name)?.({ type: name }, ctx as unknown as ExtensionContext);
  const lines = () => footer!.render(300).map(stripTerminalSequences);
  emit("session_start");
  emit("agent_start");
  assert.equal(footer, undefined);
  ctx.mode = "tui";
  emit("session_start");
  assert.equal(lines()[0], "(velocirouter) model-a [high] • $0.00");
  name = "My session"; ctx.model.provider = "anthropic"; ctx.model.id = "model-b"; thinking = "low";
  emit("session_info_changed");
  assert.equal(lines()[0], "My session • (anthropic) model-b [low] • $0.00");
  statuses.set("test", "status"); statuses.set("a", "first");
  assert.match(lines()[1], /tokens • first • status$/);
  statuses.clear();
  assert.equal(scans, 1);

  emit("agent_start");
  assert.match(lines()[1], /󰔟 0s$/);
  const beforeTick = renders;
  t.mock.timers.tick(19000);
  assert.ok(renders > beforeTick);
  emit("agent_start"); // Automatic retries do not reset the timer.
  assert.match(lines()[1], /󰔟 19s$/);
  leaf = "b";
  emit("agent_settled");
  assert.match(lines()[0], /\$2\.00/);
  assert.match(lines()[1], /󰔟 19s • 󰈸 3s$/);
  const settledRenders = renders;
  t.mock.timers.tick(1000);
  assert.ok(renders > settledRenders);
  assert.match(lines()[1], /󰔟 19s • 󰈸 2s$/);
  assert.equal(scans, 2);
  const previous = ctx.model;
  ctx.model = { ...previous, provider: "other" };
  assert.match(lines()[1], /󰔟 19s$/);
  ctx.model = previous;
  emit("session_start");
  assert.match(lines()[1], /󰔟 19s • 󰈸 2s$/);
  t.mock.timers.tick(2000);
  assert.match(lines()[1], /󰔟 19s • 󰜗 cold$/);
  const expiredRenders = renders;
  t.mock.timers.tick(2000);
  assert.equal(renders, expiredRenders);
  leaf = "a";
  emit("session_tree");
  assert.match(lines()[1], /tokens$/);

  emit("agent_start");
  assert.match(lines()[1], /󰔟 0s$/);
  footer!.dispose(); footer!.dispose();
  const disposedRenders = renders;
  t.mock.timers.tick(2000);
  assert.equal(renders, disposedRenders);
  emit("session_start");
  emit("agent_start");
  lines();
  emit("session_shutdown"); emit("session_shutdown");
  const shutdownRenders = renders;
  t.mock.timers.tick(2000);
  assert.equal(renders, shutdownRenders);
});
