import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PRESETS, findStyle, loadStyles, readChoice, saveChoice, styleDirs } from "../src/styles.ts";

async function dir(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "output-style-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  return root;
}

test("ships the Explanatory, Learning, and Concise presets", async () => {
  const { styles, broken } = await loadStyles([PRESETS]);
  assert.deepEqual(broken, []);
  assert.deepEqual(styles.map(style => style.name).sort(), ["Concise", "Explanatory", "Learning"]);
  for (const style of styles) {
    assert.ok(style.description);
    assert.match(style.prompt, new RegExp(`^# ${style.name}\n`));
  }
});

test("later dirs override earlier ones by name and bad files are reported, not fatal", async t => {
  const user = await dir(t, {
    "a.md": "---\nname: Terse\ndescription: user\nkeep-coding-instructions: true\n---\n\nuser body",
    "plain.md": "no frontmatter",
    "default.md": "---\nname: default\n---\nignored",
    "notes.txt": "ignored",
  });
  const project = await dir(t, {
    "b.md": "---\nname: terse\ndescription: project\n---\nproject body",
    "bad.md": "---\nname: [oops\n---\nbody",
  });
  const { styles, broken } = await loadStyles([user, join(user, "missing"), project]);
  assert.deepEqual(styles.map(style => style.name), ["terse", "plain"]);
  assert.deepEqual(findStyle(styles, "TERSE"), { name: "terse", description: "project", prompt: "project body" });
  assert.equal(findStyle(styles, "plain")?.prompt, "no frontmatter");
  assert.equal(broken.length, 1);
  assert.match(broken[0], new RegExp(`^${join(project, "bad.md")} \\(.+\\)$`));
});

test("project style dirs load only for trusted projects, after user dirs", () => {
  assert.deepEqual(styleDirs("/agent", "/home", "/repo", false), [PRESETS, "/home/.claude/output-styles", "/agent/output-styles"]);
  assert.deepEqual(styleDirs("/agent", "/home", "/repo", true).slice(3), ["/repo/.claude/output-styles", "/repo/.pi/output-styles"]);
});

test("the saved choice defaults to Default and rejects a bad file", async t => {
  const root = await dir(t, { "bad.json": "{\"style\": 1}" });
  const path = join(root, "nested", "config.json");
  assert.equal(await readChoice(path), "Default");
  await saveChoice(path, "Concise");
  assert.equal(await readChoice(path), "Concise");
  await assert.rejects(readChoice(join(root, "bad.json")), /needs a string "style" field/);
  await mkdir(join(root, "dir.json"));
  await assert.rejects(readChoice(join(root, "dir.json")));
});
