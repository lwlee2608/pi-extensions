import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { fetchDescription, fetchParameters, searchDescription, searchParameters } from "../src/schema.ts";

test("package exposes its source, has no runtime dependencies, and ships only src and docs", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "@lwlee2608/pi-web");
  assert.deepEqual(pkg.pi.extensions, ["./src/index.ts"]);
  assert.ok(existsSync(root + pkg.pi.extensions[0]));
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.keywords.includes("pi-package"));
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { cwd: root, encoding: "utf8" }));
  const paths: string[] = pack.files.map((file: { path: string }) => file.path);
  assert.ok(paths.includes("src/index.ts"));
  assert.ok(paths.includes("README.md"));
  assert.ok(paths.includes("LICENSE"));
  assert.ok(paths.every(path => !/^(test|node_modules)\//.test(path)));
  assert.ok(searchDescription.length + JSON.stringify(searchParameters).length <= 800);
  assert.ok(fetchDescription.length + JSON.stringify(fetchParameters).length <= 800);
});

test("registers read-only tools that render failures as errors", () => {
  const tools: { name: string; annotations?: { readOnlyHint?: boolean }; renderResult: (...args: unknown[]) => { render: (width: number) => string[] } }[] = [];
  extension({ on: () => {}, registerTool: (tool: (typeof tools)[number]) => tools.push(tool) } as unknown as ExtensionAPI);
  assert.deepEqual(tools.map(tool => tool.name), ["web_search", "web_fetch"]);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
  const colors: string[] = [];
  const theme = { fg: (color: string, text: string) => { colors.push(color); return text; }, bold: (text: string) => text };
  for (const tool of tools) {
    colors.length = 0;
    const failed = { content: [{ type: "text", text: "Exa rate limit reached.\x1b]0;pwned\x07\x1b[2J" }], details: undefined };
    const lines = tool.renderResult(failed, { expanded: false, isPartial: false }, theme, { isError: true }).render(80);
    assert.equal(lines.join("\n").trimEnd(), "Exa rate limit reached.");
    assert.deepEqual(colors, ["error"]);
  }
});
