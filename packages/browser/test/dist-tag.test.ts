import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../.github/scripts/dist-tag.sh", import.meta.url));

test("a package tag publishes to latest when its commit is on main, to next when it is only on the integration branch, and fails on a missing commit", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-browser-dist-tag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const distTag = (commit: string) => spawnSync("sh", [script, commit, "main"], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "release");
  const released = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "later on main");
  git("switch", "-q", "-c", "integrate/browser-web-store");
  git("commit", "-q", "--allow-empty", "-m", "only on the integration branch");
  assert.equal(distTag(released).stdout, "latest\n");
  assert.equal(distTag("main").stdout, "latest\n");
  assert.equal(distTag("HEAD").stdout, "next\n");
  const missing = distTag("0123456789abcdef0123456789abcdef01234567");
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
});
