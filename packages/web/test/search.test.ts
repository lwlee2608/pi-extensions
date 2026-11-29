import assert from "node:assert/strict";
import test from "node:test";
import { compact, search } from "../src/search.ts";

const result = (n: number, highlights: string) => `Title: Page ${n}\nURL: https://example.com/${n}\nPublished: N/A\nAuthor: N/A\nHighlights:\n${highlights}`;

test("drops empty metadata and cuts long highlights per result", () => {
  const out = compact([result(1, "short"), result(2, "x".repeat(5000))].join("\n\n---\n\n"), 5);
  assert.equal(out.count, 2);
  assert.doesNotMatch(out.text, /N\/A/);
  assert.match(out.text, /Highlights:\nshort/);
  assert.ok(out.text.length < 1500 * 2 + 100);
  assert.match(out.text, / …$/);
});

test("keeps markdown rules inside a result as part of that result", () => {
  const out = compact([result(1, "intro\n---\nmore"), result(2, "---\ntitle: x\n---")].join("\n\n---\n\n"), 5);
  assert.equal(out.count, 2);
  assert.match(out.text, /intro\n---\nmore/);
});

test("caps text in an unknown format by the total budget", () => {
  const out = compact("y".repeat(20_000), 2);
  assert.equal(out.count, 1);
  assert.equal(out.text.length, 3000 + 2);
});

test("reports no results for an empty reply", () => {
  assert.deepEqual(compact("  ", 5), { text: "No results.", count: 0 });
});

test("always sends the objective Exa requires", async () => {
  let args: Record<string, unknown> = {};
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    args = JSON.parse(init!.body as string).params.arguments;
    return new Response(`data: ${JSON.stringify({ result: { content: [{ type: "text", text: result(1, "hi") }] } })}\n`);
  }) as typeof globalThis.fetch;
  const out = await search("pi extensions", 3, { fetch });
  assert.deepEqual(args, { query: "pi extensions", objective: "pi extensions", numResults: 3 });
  assert.equal(out.count, 1);
});
