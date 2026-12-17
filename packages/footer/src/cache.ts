import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;
export type RequestUsage = Pick<Assistant, "timestamp" | "usage" | "stopReason">;
export type CacheModel = { provider: string; id: string; promptCache?: { short?: number; long?: number } };
export const band = 300;
const cap = 3600;
const month = 30 * 24 * 3600_000;
// Two observations can confirm a boundary. Keep hits and misses independently.
const perInterval = 2;
export const maxSamples = 2 * perInterval * (cap - band + 1);

// Signed seconds: positive for hits, negative for misses. Use request time, not completion time.
export interface Sample { at: number; seconds: number }

export interface Evidence {
  ttl?: number;
  until?: number;
  samples: Sample[];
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

// Discard disproved misses permanently, before limiting the retained history.
export function compact(samples: Sample[]) {
  const counts = new Map<number, number>();
  let laterHit = 0;
  // For equal timestamps, let a hit take precedence over a conflicting miss.
  return samples.toSorted((a, b) => b.at - a.at || b.seconds - a.seconds).filter(({ seconds: sample }) => {
    if (sample < 0 && -sample <= laterHit) return false;
    laterHit = Math.max(laterHit, sample);
    const count = counts.get(sample) ?? 0;
    counts.set(sample, count + 1);
    return count < perInterval;
  }).reverse();
}

function bounds(samples: Sample[]) {
  const hits: number[] = [], misses: number[] = [];
  for (const { seconds } of samples) {
    if (seconds > 0) hits.push(seconds);
    else misses.push(-seconds);
  }
  hits.sort((a, b) => b - a);
  misses.sort((a, b) => a - b);
  return { longest: hits[0] ?? 0, lower: hits[1], misses };
}

function expiry(misses: number[]) {
  for (let i = 1; i < misses.length; i++) {
    if (misses[i] - misses[i - 1] <= band) return bucket(misses[i - 1]) * band;
  }
}

export function addSample(state: Evidence, sample: Sample, now: number): Evidence {
  return mergeSamples(state, [sample], now);
}

export function mergeSamples(state: Evidence, batch: Sample[], now: number): Evidence {
  if (!batch.length || (state.until && now < state.until)) return state;
  const samples = compact([...state.samples, ...batch]);

  const { longest, lower, misses } = bounds(samples);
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
  const { longest, misses } = bounds(state.samples);
  if (!state.ttl && longest <= band) return;
  const ttl = expiry(misses);
  if (state.ttl && longest <= state.ttl) return Math.min(state.ttl, ttl ?? cap);
  if (ttl !== undefined) return ttl;
  if (fallback < cap || state.ttl) return cap;
}
