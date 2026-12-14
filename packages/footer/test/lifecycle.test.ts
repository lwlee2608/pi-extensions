import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import extension from "../src/index.ts";
import { prTracker } from "../src/pull-request.ts";

test("PR checks follow active use and successful commands, never redraws or idle time", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const offline = process.env.PI_OFFLINE;
  t.after(() => {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  });
  let calls = 0, number: number | null = 98;
  let activeBranch = "feature";
  let done: Promise<void> | undefined;
  extension({
    on: (name: string, handler: any) => handlers.set(name, handler),
    getThinkingLevel: () => "",
  } as unknown as ExtensionAPI, changed => {
    const tracker = prTracker(changed, async () => {
      calls++;
      return { number, until: Date.now() + 60_000 };
    }, async () => ({ repo: "org/repo", branch: activeBranch }));
    const refresh = tracker.refresh;
    tracker.refresh = (...args) => done = refresh(...args);
    return tracker;
  });
  let input: ((data: string) => void) | undefined, branch: (() => void) | undefined;
  let footer!: { render(width: number): string[] };
  let leaf: any;
  const writes: string[] = [];
  const ctx = {
    mode: "tui", cwd: "/repo", isIdle: () => true, isProjectTrusted: () => true,
    getContextUsage: () => undefined,
    sessionManager: {
      getLeafId: () => leaf?.id ?? null, getLeafEntry: () => leaf,
      getSessionName: () => "Work", getBranch: () => [],
    },
    ui: {
      onTerminalInput: (fn: typeof input) => { input = fn; return () => { input = undefined; }; },
      setFooter: (factory: any) => {
        footer = factory({ requestRender() {}, terminal: { write: (s: string) => writes.push(s) } }, {}, {
          getExtensionStatuses: () => new Map(), getGitBranch: () => activeBranch,
          onBranchChange: (fn: typeof branch) => { branch = fn; return () => { branch = undefined; }; },
        });
      },
    },
  } as unknown as ExtensionContext;
  const emit = (type: string, data = {}) => handlers.get(type)!({ type, ...data }, ctx);
  const head = () => stripTerminalSequences(footer.render(100)[0]);
  process.env.PI_OFFLINE = "1";
  emit("session_start");
  assert.equal(done, undefined);
  emit("session_shutdown");
  delete process.env.PI_OFFLINE;
  emit("session_start");
  await done;
  assert.match(head(), /^Work PR #98 •/);
  t.mock.timers.tick(59_999);
  input!("\x1b[I");
  await done;
  assert.equal(calls, 1);
  number = null; // Merged outside Pi.
  t.mock.timers.tick(120_000);
  for (let i = 0; i < 100; i++) head();
  input!("\x1b[O");
  await done;
  assert.equal(calls, 1);
  input!("\x1b[I");
  input!("a");
  await done;
  assert.equal(calls, 2);
  assert.doesNotMatch(head(), /PR #/);
  number = 99;
  const bash = (command: string, isError = false) => emit("tool_result", { toolName: "bash", input: { command }, isError });
  bash("git push", true);
  bash("gh pr view");
  await done;
  assert.equal(calls, 2);
  bash("gh pr create --fill");
  await done;
  assert.match(head(), /PR #99/);
  activeBranch = "new-branch";
  branch!();
  assert.doesNotMatch(head(), /PR #/);
  assert.equal(calls, 3);
  input!("a");
  await done;
  assert.equal(calls, 4);
  bash("git push");
  await done;
  assert.equal(calls, 5);
  const command = "gh pr merge 99";
  emit("user_bash", { command });
  t.mock.timers.tick(500);
  assert.equal(calls, 5);
  number = null;
  leaf = { id: "1", type: "message", message: { role: "bashExecution", command, exitCode: 0 } };
  t.mock.timers.tick(250);
  await done;
  assert.equal(calls, 6);
  assert.doesNotMatch(head(), /PR #/);
  emit("session_shutdown");
  assert.equal(input, undefined);
  assert.equal(branch, undefined);
  assert.deepEqual(writes, []);
});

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
    isProjectTrusted: () => false,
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
