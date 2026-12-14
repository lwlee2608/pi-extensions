import type { ContextUsage, SessionEntry } from "@earendil-works/pi-coding-agent";
import { hyperlink, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

export interface Totals {
  cost: number;
  cached: number;
  fresh: number;
  elapsed?: number;
  cacheExpires?: number;
}

export function summarize(
  entries: readonly SessionEntry[], defaultTtl = 300, active?: { provider: string; id: string },
): Totals {
  const totals: Totals = { cost: 0, cached: 0, fresh: 0 };
  let started: number | undefined;
  let ttl = defaultTtl;
  let lastRequest = -Infinity;
  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") {
      started = Date.parse(entry.timestamp);
      totals.elapsed = undefined;
      continue;
    }
    const usage = entry.type === "message"
      ? (entry.message.role === "assistant" || entry.message.role === "toolResult" ? entry.message.usage : undefined)
      : (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage : undefined);
    if (!usage) continue;
    totals.cost += usage.cost.total;
    totals.cached += usage.cacheRead;
    totals.fresh += usage.input + usage.cacheWrite;

    const assistant = entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
    const source = assistant ?? (entry.type === "usage" && entry.kind === "cache_warm" ? entry : undefined);
    if (!source) continue;
    const time = Date.parse(entry.timestamp);
    if (assistant && started !== undefined) totals.elapsed = time - started;
    if (usage.input + usage.cacheRead + usage.cacheWrite === 0) continue;
    if (active && (source.provider !== active.provider || source.model !== active.id)) continue;
    // Pi can refresh the cache before it persists a long response.
    const requestTime = assistant?.timestamp ?? time;
    if (requestTime < lastRequest) continue;
    lastRequest = requestTime;
    if (usage.cacheWrite > 0 && usage.cacheWrite1h !== undefined) {
      ttl = usage.cacheWrite1h > 0 ? 3600 : 300;
    } else if (usage.cacheWrite > 0 || usage.cacheRead === 0) {
      ttl = defaultTtl;
    }
    totals.cacheExpires = requestTime + ttl * 1000;
  }
  return totals;
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = (n: number) => String(n % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}m${remainder(seconds)}s`;
  return `${Math.floor(minutes / 60)}h${remainder(minutes)}m`;
}

const reset = "\x1b[0m";
const dim = "\x1b[2m";
const color = (code: number, text: string, bold = false) =>
  `${reset}\x1b[${bold ? "1;" : ""}38;5;${code}m${text}${reset}${dim}`;

function contextLine({ tokens, contextWindow, percent }: ContextUsage): string {
  const used = tokens !== null && contextWindow > 0 ? tokens * 100 / contextWindow : percent;
  if (used === null) return "";
  const rounded = Math.max(0, Math.round(used));
  const filled = Math.min(18, Math.floor(rounded * 18 / 100));
  const tint = tokens === null ? 252 : tokens < 200_000 ? 114 : tokens <= 500_000 ? 221 : 167;
  const bar = color(tint, "━".repeat(filled) + "\x1b[38;5;238m" + "━".repeat(18 - filled));
  let line = `[${bar}] ${color(tint, `${rounded}%`)}`;
  if (tokens !== null && contextWindow > 0) {
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    line += `  ${color(tint, `${k(tokens)} / ${k(contextWindow)}`)} tokens`;
  }
  return line;
}

export interface FooterSnapshot {
  name?: string;
  pr?: { number: number; url: string };
  provider?: string;
  model: string;
  thinking: string;
  context?: ContextUsage;
  totals: Totals;
  elapsed?: number;
  statuses: readonly string[];
}

export function renderFooter(snapshot: FooterSnapshot, width: number, now = Date.now()): string[] {
  const { name, provider, model, thinking, context, totals, elapsed = totals.elapsed } = snapshot;
  let head = name ? color(250, stripTerminalSequences(name), true) : "";
  if (snapshot.pr) {
    const { number, url } = snapshot.pr;
    if (head) head += " ";
    head += hyperlink(`${color(245, "PR")} ${color(117, `#${number}`)}`, url);
  }
  if (head) head += " • ";
  if (provider) head += `(${stripTerminalSequences(provider)}) `;
  head += color(180, stripTerminalSequences(model));
  if (thinking) head += ` ${color(255, `[${thinking}]`)}`;
  head += ` • $${totals.cost.toFixed(2)}`;
  const input = totals.cached + totals.fresh;
  if (input > 0) {
    const hit = Math.round(totals.cached * 100 / input);
    const fresh = totals.fresh < 1000 ? totals.fresh : `${(totals.fresh / 1000).toFixed(1)}k`;
    head += ` (${hit}% cached, ${fresh} new)`;
  }

  const details = context ? [contextLine(context)] : [];
  if (elapsed !== undefined) details.push(`󰔟 ${formatDuration(elapsed)}`);
  if (totals.cacheExpires !== undefined) {
    const left = Math.ceil((totals.cacheExpires - now) / 1000);
    details.push(left > 0 ? `${color(208, "󰈸")} ${formatDuration(left * 1000)}` : color(51, "󰜗 cold"));
  }
  const line = [...details, ...snapshot.statuses].filter(Boolean).join(" • ");
  return [head, line].filter(Boolean).map(text =>
    truncateToWidth(dim + text.replace(/[\r\n\t]/g, " ") + reset, width));
}
