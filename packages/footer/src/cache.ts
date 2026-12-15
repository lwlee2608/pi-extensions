import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;
export type RequestUsage = Pick<Assistant, "timestamp" | "usage" | "stopReason">;
export type CacheModel = { provider: string; id: string; promptCache?: { short?: number; long?: number } };
export const band = 300;
const cap = 3600;
const month = 30 * 24 * 3600_000;
const repeats = 3;

export interface Evidence {
  ttl?: number;
  until?: number;
  // Positive seconds for hits, negative for misses. Keep the last three per band.
  samples: number[];
}

export function cacheTier(usage: Assistant["usage"]) {
  if (usage.cacheWrite > 0 && usage.cacheWrite1h !== undefined) return usage.cacheWrite1h > 0 ? cap : band;
}

export function requestPairs() {
  let previous: { start: number; tokens: number } | undefined;
  let supported = false;
  function reset() { previous = undefined; supported = false; }

  function observe(message: RequestUsage) {
    const { timestamp: start, usage, stopReason } = message;
    if (!["stop", "length", "toolUse"].includes(stopReason) || cacheTier(usage)) return reset();
    const tokens = usage.input + usage.cacheWrite + usage.cacheRead;
    const last = previous;
    previous = tokens > 0 ? { start, tokens } : undefined;
    if (!last || !previous || tokens < last.tokens) return;
    const hit = usage.cacheRead >= last.tokens / 2;
    if (hit) supported = true;
    const seconds = Math.floor((start - last.start) / 1000);
    if (seconds < band) return;
    if (hit) return Math.min(seconds, cap);
    if (supported && usage.cacheRead === 0 && seconds <= cap) return -seconds;
  }
  return { observe, reset };
}

function bucket(seconds: number) { return Math.floor(Math.abs(seconds) / band); }

export function addSample(state: Evidence, sample: number, now: number): Evidence {
  if (state.until && now < state.until) return state;
  const samples = [...state.samples, sample];
  const same = samples.filter(s => bucket(s) === bucket(sample));
  if (same.length > repeats) samples.splice(samples.indexOf(same[0]), 1);

  let lower = 0, upper = Infinity;
  for (let i = 1; i <= cap / band; i++) {
    const recent = samples.filter(s => bucket(s) === i);
    if (recent.length < repeats) continue;
    if (recent.every(s => s > 0)) lower = Math.min(...recent);
    if (recent.every(s => s < 0)) upper = Math.min(upper, -Math.min(...recent));
  }
  const ttl = bucket(lower) * band;
  const conflict = samples.some(s => s < 0 ? -s <= lower : s >= upper);
  if (ttl && !conflict && (lower === cap || upper - lower <= band)) {
    return { ttl, until: now + month, samples: [] };
  }
  return { ...state, samples };
}

export function estimate(state: Evidence, fallback: number) {
  if (state.ttl) return state.ttl;
  for (let ttl = cap; ttl > fallback; ttl -= band) {
    if (state.samples.some(s => s < 0 && -s <= ttl)) continue;
    if (state.samples.filter(s => s >= ttl && s < ttl + band).length === repeats) return ttl;
  }
}
