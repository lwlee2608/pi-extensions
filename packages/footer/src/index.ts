import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openCache } from "./cache-store.ts";
import type { CacheModel, RequestUsage } from "./cache.ts";
import { renderFooter, summarize } from "./footer.ts";
import { changesTarget, onActivity, userCommands } from "./activity.ts";
import { changesPullRequest, prTracker, sharedLookup } from "./pull-request.ts";

export default function (pi: ExtensionAPI, createTracker = prTracker): void {
  const lookup = sharedLookup(join(getAgentDir(), "pi-footer", "prs"));
  let check: ((force?: boolean) => void) | undefined;
  let watchCommand: ((command: string) => void) | undefined;
  let started: number | undefined;
  let elapsed: number | undefined;
  let requestRender: (() => void) | undefined;
  let dispose: (() => void) | undefined;

  const cacheRoot = join(getAgentDir(), "pi-footer", "cache-ttl");
  const long = process.env.PI_CACHE_RETENTION === "long";
  const declared = (model?: CacheModel) => long ? model?.promptCache?.long : model?.promptCache?.short;
  let cache: Awaited<ReturnType<typeof openCache>> | undefined;

  let pendingRequest: { request: RequestUsage; signal?: AbortSignal } | undefined;
  function resetPair() {
    pendingRequest = undefined;
    cache?.reset();
  }

  function matches(model?: CacheModel) {
    return model && cache?.model.provider === model.provider && cache.model.id === model.id;
  }

  async function select(model?: CacheModel) {
    resetPair();
    await cache?.flush();
    cache = model && declared(model) === undefined ? await openCache(cacheRoot, model, long) : undefined;
    requestRender?.();
  }

  function start(): void {
    if (!requestRender || started !== undefined) return;
    started = performance.now();
    requestRender();
  }

  pi.on("session_start", (_event, ctx) => {
    dispose?.();
    elapsed = undefined;
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, _theme, footerData) => {
      const refresh = () => tui.requestRender();
      requestRender = refresh;
      let timer: ReturnType<typeof setInterval> | undefined;
      let leaf: string | null | undefined;
      let previousModel: typeof ctx.model;
      let totals = summarize([]);
      const pr = createTracker(refresh, lookup);
      let stopWatch: (() => void) | undefined;
      if (ctx.isProjectTrusted() && !/^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "")) {
        const update = (force = false) => { void pr.refresh(ctx.cwd, force, () => footerData.getGitBranch()); };
        check = update;
        // Initialize Pi’s branch cache.
        footerData.getGitBranch();
        const unbranch = footerData.onBranchChange(() => {
          if (pr.matches(ctx.cwd, footerData.getGitBranch())) return;
          pr.clear();
          if (!ctx.isIdle()) update();
        });
        const unlisten = onActivity(ctx, tui, () => { if (pr.stale) update(); });
        const commands = userCommands(ctx, update);
        watchCommand = commands.watch;
        stopWatch = () => {
          commands.stop();
          unbranch();
          unlisten();
          pr.clear();
        };
        update();
      }
      const cleanup = () => {
        clearInterval(timer);
        if (dispose !== cleanup) return;
        stopWatch?.();
        watchCommand = undefined;
        check = undefined;
        started = undefined;
        requestRender = undefined;
        dispose = undefined;
      };
      dispose = cleanup;
      if (!ctx.isIdle()) start();
      return {
        dispose: cleanup,
        invalidate() { leaf = undefined; },
        render(width: number): string[] {
          const currentLeaf = ctx.sessionManager.getLeafId();
          const model = ctx.model;
          if (leaf !== currentLeaf || previousModel !== model) {
            totals = summarize(ctx.sessionManager.getBranch(), model);
            previousModel = model;
            leaf = currentLeaf;
          }
          const now = Date.now();
          const explicit = totals.reportedTtl ?? declared(model);
          const learned = explicit === undefined && matches(model) ? cache?.ttl : undefined;
          const ttl = explicit ?? learned ?? (long ? 3600 : 300);
          const cacheExpires = totals.cacheStart === undefined ? undefined : totals.cacheStart + ttl * 1000;
          const ticking = started !== undefined || (cacheExpires ?? 0) > now;
          if (ticking && !timer && dispose === cleanup) {
            timer = setInterval(refresh, 1000);
            timer.unref();
          } else if (!ticking && timer) {
            clearInterval(timer);
            timer = undefined;
          }
          return renderFooter({
            name: ctx.sessionManager.getSessionName(),
            pr: pr.link,
            provider: model?.provider,
            model: model?.id ?? "No model",
            thinking: pi.getThinkingLevel(),
            context: ctx.getContextUsage(),
            totals, cacheExpires, inferred: learned !== undefined,
            elapsed: started === undefined ? elapsed : performance.now() - started,
            statuses: [...footerData.getExtensionStatuses()]
              .sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text),
          }, width, now);
        },
      };
    });
    if (ctx.model && declared(ctx.model) === undefined) return select(ctx.model);
  });
  pi.on("model_select", (event, ctx) => {
    if (ctx.mode === "tui") return select(event.model);
  });
  // Pi rebuilds the branch for turn_end handlers. Commit at the next lightweight boundary instead.
  async function finishRequest() {
    const pending = pendingRequest;
    pendingRequest = undefined;
    if (!pending || !cache) return;
    if (pending.signal?.aborted) return resetPair();
    const prior = cache.ttl;
    await cache.observe(pending.request);
    if (cache?.ttl !== prior) requestRender?.();
  }
  pi.on("turn_start", finishRequest);
  pi.on("agent_end", finishRequest);
  pi.on("message_end", async ({ message }, ctx) => {
    if (ctx.mode !== "tui" || message.role !== "assistant") return;
    const model = ctx.model;
    if (!model || message.provider !== model.provider || message.model !== model.id || declared(model) !== undefined) {
      return resetPair();
    }
    if (!matches(model)) await select(model);
    if (cache?.paused) return;
    const { timestamp, usage, stopReason } = message;
    pendingRequest = { request: { timestamp, usage, stopReason }, signal: ctx.signal };
  });
  pi.on("cache_warming_decision", resetPair);
  pi.on("session_compact", resetPair);
  pi.on("agent_start", () => { start(); check?.(); });
  pi.on("user_bash", event => watchCommand?.(event.command));
  pi.on("tool_result", event => {
    if (event.isError || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
    const command = event.input.command;
    if (typeof command !== "string") return;
    if (changesPullRequest(command)) check?.(true);
    else if (changesTarget(command)) check?.();
  });
  pi.on("agent_settled", () => {
    if (started !== undefined) elapsed = performance.now() - started;
    started = undefined;
    requestRender?.();
  });
  pi.on("session_tree", () => {
    resetPair();
    elapsed = undefined;
    requestRender?.();
  });
  pi.on("session_info_changed", () => requestRender?.());
  pi.on("session_shutdown", () => {
    dispose?.();
    resetPair();
    const pending = cache?.flush();
    cache = undefined;
    return pending;
  });
}
