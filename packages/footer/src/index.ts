import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderFooter, summarize } from "./footer.ts";

export default function (pi: ExtensionAPI): void {
  let started: number | undefined;
  let elapsed: number | undefined;
  let requestRender: (() => void) | undefined;
  let dispose: (() => void) | undefined;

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
      const cleanup = () => {
        clearInterval(timer);
        if (dispose !== cleanup) return;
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
            const long = process.env.PI_CACHE_RETENTION === "long";
            const ttl = long ? model?.promptCache?.long ?? 3600 : model?.promptCache?.short ?? 300;
            totals = summarize(ctx.sessionManager.getBranch(), ttl, model);
            previousModel = model;
            leaf = currentLeaf;
          }
          const now = Date.now();
          const ticking = started !== undefined || (totals.cacheExpires ?? 0) > now;
          if (ticking && !timer && dispose === cleanup) {
            timer = setInterval(refresh, 1000);
            timer.unref();
          } else if (!ticking && timer) {
            clearInterval(timer);
            timer = undefined;
          }
          return renderFooter({
            name: ctx.sessionManager.getSessionName(),
            provider: model?.provider,
            model: model?.id ?? "No model",
            thinking: pi.getThinkingLevel(),
            context: ctx.getContextUsage(),
            totals,
            elapsed: started === undefined ? elapsed : performance.now() - started,
            statuses: [...footerData.getExtensionStatuses()]
              .sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text),
          }, width, now);
        },
      };
    });
  });
  pi.on("agent_start", start);
  pi.on("agent_settled", () => {
    if (started !== undefined) elapsed = performance.now() - started;
    started = undefined;
    requestRender?.();
  });
  pi.on("session_tree", () => {
    elapsed = undefined;
    requestRender?.();
  });
  pi.on("session_info_changed", () => requestRender?.());
  pi.on("session_shutdown", () => dispose?.());
}
