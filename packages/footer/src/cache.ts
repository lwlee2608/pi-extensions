import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;
export type RequestUsage = Pick<Assistant, "timestamp" | "usage" | "stopReason">;
export type CacheModel = { provider: string; id: string; promptCache?: { short?: number; long?: number } };
export const band = 300;
const cap = 3600;
const month = 30 * 24 * 3600_000;
const perBand = 4;
export const maxSamples = perBand * (cap / band);

export interface Evidence {
  ttl?: number;
  until?: number;
  // Positive seconds for hits, negative for misses. Keep the last four per band.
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

// Two nearby misses suggest expiry. A later hit at that interval rules it out.
function expiry(samples: number[]) {
  const misses: number[] = [];
  let laterHit = 0;
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    if (sample > 0) {
      laterHit = Math.max(laterHit, sample);
      continue;
    }
    const seconds = -sample;
    if (seconds <= laterHit) continue;
    misses.push(seconds);
  }
  misses.sort((a, b) => a - b);
  for (let i = 1; i < misses.length; i++) {
    if (misses[i] - misses[i - 1] <= band) return bucket(misses[i - 1]) * band;
  }
}

export function addSample(state: Evidence, sample: number, now: number): Evidence {
  if (state.until && now < state.until) return state;
  const samples = [...state.samples, sample];
  const same = samples.filter(s => bucket(s) === bucket(sample));
  if (same.length > perBand) samples.splice(samples.indexOf(same[0]), 1);

  const lower = samples.filter(s => s > 0).sort((a, b) => b - a)[1];
  const longest = Math.max(...samples);
  const misses = samples.filter(s => s < 0).map(s => -s).sort((a, b) => a - b);
  const conflict = misses[0] <= longest;
  if (lower && !conflict && (lower === cap || misses[1] <= lower + band)) {
    const ttl = lower === cap ? cap : bucket(misses[0]) * band;
    if (state.ttl && ttl > state.ttl && longest <= state.ttl) return { ...state, samples };
    const pause = state.ttl === ttl ? 3 * month : month;
    return { ttl, until: now + pause, samples: [] };
  }
  return { ...state, samples };
}

export function estimate(state: Evidence, fallback: number) {
  const longest = Math.max(...state.samples);
  if (!state.ttl && longest <= band) return;
  const ttl = expiry(state.samples);
  if (state.ttl && longest <= state.ttl) return Math.min(state.ttl, ttl ?? cap);
  if (ttl !== undefined) return ttl;
  if (fallback < cap || state.ttl) return cap;
}
