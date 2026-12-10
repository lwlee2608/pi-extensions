import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zipExtension } from "../scripts/zip.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

test("store zip carries the extension with icons, without the dev key, and with the same permissions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-browser-zip-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zip = await zipExtension(dir);
  const source = JSON.parse(await readFile(root + "chrome/manifest.json", "utf8"));
  const zipped = JSON.parse(execFileSync("unzip", ["-p", zip, "manifest.json"], { encoding: "utf8" }));
  const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n");
  assert.ok(source.key);
  assert.equal(zipped.key, undefined);
  assert.deepEqual(zipped.permissions, source.permissions);
  assert.deepEqual(zipped.host_permissions, source.host_permissions);
  assert.deepEqual(zipped, (({ key, ...rest }) => rest)(source));
  assert.equal(zipped.icons["128"], "icons/icon-128.png");
  for (const icon of [...Object.values(zipped.icons), ...Object.values(zipped.action.default_icon)]) assert.ok(entries.includes(icon as string), `${icon}`);
  assert.ok(entries.includes("background.js"));
});
