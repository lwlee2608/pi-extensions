import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { changesPullRequest, currentTarget, prTracker, sharedLookup } from "../src/pull-request.ts";

async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "pi-footer-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const target = { repo: "org/repo", branch: "feat/footer" };

test("resolves the current GitHub origin and branch without a network request", async t => {
  const cwd = await directory(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", target.branch);
  git("remote", "add", "origin", "git@github.com:Org/Repo.git");
  assert.deepEqual(await currentTarget(cwd), target);
  git("remote", "set-url", "origin", "https://github.com/org/repo");
  assert.deepEqual(await currentTarget(cwd), target);
  git("remote", "set-url", "origin", "https://github.com.example.org/org/repo");
  assert.equal(await currentTarget(cwd), undefined);
});

test("sessions share one request per repo and branch for hits, misses and errors", async t => {
  const dir = await directory(t);
  let now = 0, calls = 0;
  let number: number | null = 98;
  let offline = false;
  const github = async () => {
    calls++;
    if (offline) throw new Error("offline");
    return number;
  };
  const a = sharedLookup(dir, github, () => now);
  const b = sharedLookup(dir, github, () => now);
  const results = await Promise.all([a(target, false), b(target, false), a(target, false)]);
  assert.deepEqual(results.map(r => r.number), [98, 98, 98]);
  assert.equal(calls, 1);
  number = null;
  now = 59_999;
  assert.equal((await b(target, false)).number, 98);
  now++;
  assert.equal((await a(target, false)).number, null);
  assert.equal((await b(target, false)).number, null);
  assert.equal(calls, 2);
  number = 99;
  assert.equal((await b({ ...target, repo: "other/repo" }, false)).number, 99);
  assert.equal((await b({ ...target, branch: "other" }, false)).number, 99);
  assert.equal((await a(target, true)).number, 99);
  assert.equal(calls, 5);
  offline = true;
  assert.equal((await b(target, true)).number, null);
  now += 299_999;
  assert.equal((await a(target, false)).number, null);
  assert.equal(calls, 6);
  offline = false;
  now++;
  assert.equal((await a(target, false)).number, 99);
  assert.equal(calls, 7);
  offline = true;
  assert.equal((await b(target, true)).number, null);
  offline = false;
  assert.equal((await a(target, true)).number, 99);
  assert.equal(calls, 9);
});

test("late responses cannot replace a different branch or repository or revive a disposed link", async () => {
  let current = target;
  let resolve!: (number: number) => void;
  const tracker = prTracker(() => {}, async ({ branch }) => ({
    number: branch === "slow" ? await new Promise<number>(done => { resolve = done; }) : 99,
    until: 60_000,
  }), async () => current);
  const link = () => tracker.link?.url;
  await tracker.refresh(".");
  assert.equal(link(), "https://github.com/org/repo/pull/99");
  current = { ...target, branch: "slow" };
  const slow = tracker.refresh(".");
  await Promise.resolve();
  assert.equal(link(), undefined);
  tracker.clear();
  current = { ...target, repo: "other/repo" };
  await tracker.refresh(".");
  resolve(98);
  await slow;
  assert.equal(link(), "https://github.com/other/repo/pull/99");
  current = { ...current, branch: "slow" };
  const closing = tracker.refresh(".");
  await Promise.resolve();
  tracker.clear();
  resolve(100);
  await closing;
  assert.equal(link(), undefined);
});

test("a coalesced branch switch cannot publish a stale PR without a branch event", async () => {
  let current = target;
  const tracker = prTracker(() => {}, async () => {
    current = { ...target, branch: "main" };
    return { number: 98, until: 60_000 };
  }, async () => current, () => 0);
  await tracker.refresh(".");
  assert.equal(tracker.link, undefined);
  assert.ok(tracker.stale);
});

test("a fast cached result waits for Pi without a second lookup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let git = "B", pi = "A", calls = 0;
  const tracker = prTracker(() => {}, async () => {
    calls++;
    return { number: 98, until: 60_000 };
  }, async () => ({ ...target, branch: git }), () => 0);
  for (const settled of ["A", "B"]) {
    git = "B";
    const pending = tracker.refresh(".", false, () => pi);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tracker.link, undefined);
    git = pi = settled;
    t.mock.timers.tick(600);
    await pending;
    assert.equal(Boolean(tracker.link), settled === "B");
    assert.equal(tracker.stale, settled === "A");
  }
  assert.equal(calls, 2);
});

test("only push and PR changes bypass freshness", () => {
  for (const cmd of [
    "git push origin HEAD", "cd src && git push", "gh pr create --fill", "gh pr merge 98", "gh pr reopen",
    'git -C "path with spaces" push', 'GIT_SSH_COMMAND="ssh -i ~/.ssh/work" git push',
    'gh -R"$REPO" pr merge', 'gh pr -R"$REPO" merge',
    "gh pr -R org/repo merge 100", "gh pr --repo=org/repo reopen", "gh pr --repo org/repo close",
    "git status\ngit push", "cd 'dir ; test' && git -C 'my repo' -c push.default=current push",
    "GH_PROMPT_DISABLED=1 gh pr merge 100", "gh -R org/repo pr create --fill", "git -c push.default=current push",
  ]) {
    assert.ok(changesPullRequest(cmd), cmd);
  }
  for (const cmd of [
    "git status", "gh pr view", "gh pr list", "echo git push", "git pushy", "gh pr -R org/repo view",
    'echo "ok && git push"', "echo ok # git push", 'git -C "my repo" log', "gh pr create-draft",
  ]) {
    assert.ok(!changesPullRequest(cmd), cmd);
  }
});
