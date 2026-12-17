import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { addSample, band, estimate, maxSamples, requestPairs, type CacheModel, type Evidence } from "./cache.ts";

async function read(path: string): Promise<Evidence> {
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    if (Array.isArray(state.samples) && state.samples.length <= maxSamples &&
        state.samples.every((n: number) => Number.isInteger(n) && Math.abs(n) >= band && Math.abs(n) <= 3600) &&
        (state.ttl === undefined && state.until === undefined ||
          state.ttl > 0 && state.ttl <= 3600 && state.ttl % band === 0 && Number.isSafeInteger(state.until))) {
      return state;
    }
  } catch { /* Missing or unreadable evidence is a cold start. */ }
  return { samples: [] };
}

export async function openCache(root: string, model: CacheModel, long: boolean) {
  const key = createHash("sha256").update(JSON.stringify([model.provider, model.id, long])).digest("hex");
  const path = join(root, `${key}.json`);
  const pairs = requestPairs();
  const pending: number[] = [];
  let state = await read(path);
  let generation = state.until;
  let nextCheck = Date.now() + band * 1000;

  function adopt(latest: Evidence) {
    if (latest.until === undefined || latest.until === generation) return false;
    pending.length = 0;
    generation = latest.until;
    state = latest;
    pairs.reset();
    ttl = latest.ttl;
    return true;
  }
  const fallback = long ? 3600 : band;
  let ttl = estimate(state, fallback);

  async function flush() {
    if (!pending.length) return;
    const batch = pending.splice(0);
    const tmp = `${path}.${randomUUID()}`;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const release = await lockfile.lock(path, {
        realpath: false, retries: { retries: 5, minTimeout: 20, maxTimeout: 100 }, onCompromised: () => {},
      });
      try {
        // Merge samples, not snapshots. A different session may have finished learning.
        const latest = await read(path);
        if (adopt(latest)) return;
        const now = Date.now();
        state = batch.reduce((next, sample) => addSample(next, sample, now), latest);
        if (state.until !== generation) pairs.reset();
        await writeFile(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
        await rename(tmp, path);
        generation = state.until;
      } finally {
        await release();
        await rm(tmp, { force: true });
      }
    } catch { /* Local estimates still work without writable storage. */ }
    finally { ttl = estimate(state, fallback); }
  }

  return {
    model, flush, reset: pairs.reset,
    get ttl() { return ttl; },
    get paused() { return Date.now() < (state.until ?? 0); },
    async observe(message: Parameters<typeof pairs.observe>[0]) {
      if (message.timestamp < (state.until ?? 0)) return;
      // Pick up another session's pause even if this session has no eligible samples.
      if (Date.now() >= nextCheck) {
        nextCheck = Date.now() + band * 1000;
        const latest = await read(path);
        if (!adopt(latest) && latest.until === generation) {
          const now = Date.now();
          state = pending.reduce((next, sample) => addSample(next, sample, now), latest);
          ttl = estimate(state, fallback);
          if (state.until !== generation) {
            pairs.reset();
            await flush();
          }
        }
        if (message.timestamp < (state.until ?? 0)) return;
      }
      const sample = pairs.observe(message);
      if (!sample) return;
      pending.push(sample);
      state = addSample(state, sample, Date.now());
      if ((state.until ?? 0) > Date.now()) pairs.reset();
      const prior = ttl;
      ttl = estimate(state, fallback);
      if (ttl !== prior || pending.length >= 3 || (state.until ?? 0) > Date.now()) await flush();
    },
  };
}
