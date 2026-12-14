import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";

const run = promisify(execFile);
const minute = 60_000;
export interface Target { repo: string; branch: string }
interface Result { number: number | null; until: number }

export async function currentTarget(cwd: string): Promise<Target | undefined> {
  const git = async (...args: string[]) => (await run("git", args, { cwd, timeout: 2000 })).stdout.trim();
  const [remote, branch] = await Promise.all([
    git("remote", "get-url", "origin"), git("symbolic-ref", "--quiet", "HEAD"),
  ]);
  const match = /^(?:https:\/\/(?:[^/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
  if (!match || !branch.startsWith("refs/heads/")) return;
  return { repo: match[1].toLowerCase(), branch: branch.slice(11) };
}

async function openPullRequest({ repo, branch }: Target): Promise<number | null> {
  const head = `${repo.split("/")[0]}:${branch}`;
  const { stdout } = await run("gh", [
    "api", "--hostname", "github.com", `repos/${repo}/pulls`, "--method", "GET",
    "-f", "state=open", "-f", `head=${head}`, "-f", "per_page=1", "--jq", "map(.number)",
  ], { timeout: 5000, killSignal: "SIGKILL", env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
  const numbers = JSON.parse(stdout);
  if (!Array.isArray(numbers)) throw new Error("Invalid GitHub response");
  if (!numbers.length) return null;
  if (!validNumber(numbers[0])) throw new Error("Invalid PR number");
  return numbers[0];
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function sharedLookup(root: string, lookup = openPullRequest, now = Date.now) {
  return async (target: Target, force: boolean): Promise<Result> => {
    const key = createHash("sha256").update(JSON.stringify([target.repo, target.branch])).digest("hex");
    const path = join(root, `${key}.json`);
    await mkdir(root, { recursive: true, mode: 0o700 });
    // Another session may have cached the result.
    const release = await lockfile.lock(path, {
      realpath: false, retries: { retries: 26, minTimeout: 25, maxTimeout: 250, randomize: true },
      onCompromised: () => {},
    });
    const tmp = `${path}.${randomUUID()}`;
    try {
      const cached = await readFile(path, "utf8").then(JSON.parse).catch(() => null);
      if (cached?.until > now() && Number.isFinite(cached.until) && !force &&
          (cached.number === null || validNumber(cached.number))) return cached;
      let result: Result;
      try {
        result = { number: await lookup(target), until: now() + minute };
      } catch {
        result = { number: null, until: now() + 5 * minute };
      }
      await writeFile(tmp, JSON.stringify(result), { mode: 0o600, flag: "wx" });
      await rename(tmp, path);
      return result;
    } finally {
      await release();
      await rm(tmp, { force: true });
    }
  };
}

export function prTracker(
  changed: () => void, lookup: ReturnType<typeof sharedLookup>, resolve = currentTarget, now = Date.now,
) {
  let version = 0;
  let forcePending = false;
  let directory: string | undefined;
  let repo: string | undefined;
  let branch: string | undefined;
  let nextCheck = 0;
  let link: { number: number; url: string } | undefined;

  function show(number?: number | null) {
    const next = number ? { number, url: `https://github.com/${repo}/pull/${number}` } : undefined;
    if (link?.url === next?.url) return;
    link = next;
    changed();
  }

  function clear() {
    version++;
    directory = undefined;
    forcePending = false;
    nextCheck = 0;
    show();
  }

  async function refresh(cwd: string, force = false, piBranch?: () => string | null) {
    const id = ++version;
    forcePending ||= force;
    nextCheck = Infinity;
    try {
      const target = await resolve(cwd);
      if (id !== version) return;
      const bypass = forcePending;
      forcePending = false;
      if (!target) {
        directory = undefined;
        nextCheck = now() + minute;
        show();
        return;
      }
      if (target.repo !== repo || target.branch !== branch) show();
      directory = cwd;
      ({ repo, branch } = target);
      const result = await lookup(target, bypass);
      if (id !== version) return;
      if (piBranch && piBranch() !== target.branch) {
        show();
        await delay(550);
        if (id !== version) return;
      }
      const current = await resolve(cwd);
      if (id !== version) return;
      if (current?.repo !== target.repo || current.branch !== target.branch ||
          (piBranch && piBranch() !== target.branch)) return clear();
      nextCheck = result.until;
      show(result.number);
    } catch {
      if (id !== version) return;
      directory = undefined;
      forcePending = false;
      nextCheck = now() + minute;
      show();
    }
  }

  return {
    refresh, clear,
    matches: (cwd: string, name: string | null) => cwd === directory && name === branch,
    get link() { return link; },
    get stale() { return now() >= nextCheck; },
  };
}

export function changesPullRequest(command: string): boolean {
  return command.split(/[;&|\n]/).some(part => {
    const cmd = part.trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "");
    if (/^git\s+(?:-[cC]\s*\S+\s+)*push(?:\s|$)/.test(cmd)) return true;
    return /^gh\s+(?:(?:-R\s*|--repo[=\s]+)\S+\s+)?pr\s+(?:create|close|merge|reopen|edit|ready|update-branch|review|comment|lock|unlock)(?:\s|$)/.test(cmd);
  });
}
