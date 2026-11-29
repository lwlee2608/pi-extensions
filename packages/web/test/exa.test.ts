import assert from "node:assert/strict";
import test from "node:test";
import { callExa, parseReply } from "../src/exa.ts";

const sse = (payload: unknown) => `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
const ok = (text: string) => sse({ result: { content: [{ type: "text", text }] }, jsonrpc: "2.0", id: 1 });

test("reads text from an event-stream reply", () => {
  assert.equal(parseReply(ok("Title: A\nURL: https://a.test")), "Title: A\nURL: https://a.test");
});

test("throws on a tool error and names the key on rate limits", () => {
  assert.throws(() => parseReply(sse({ result: { content: [{ type: "text", text: "Error fetching URL(s): x: UNSUPPORTED_URL" }], isError: true } })), /UNSUPPORTED_URL/);
  assert.throws(() => parseReply(sse({ result: { content: [{ type: "text", text: "web_search_exa error (429): Too many requests" }], isError: true } })), /EXA_API_KEY/);
});

test("throws on a plain JSON-RPC error and on unreadable bodies", () => {
  assert.throws(() => parseReply(JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: "Unknown tool: nope" }, id: 1 })), /Unknown tool: nope/);
  assert.throws(() => parseReply("<html>busy</html>"), /unreadable/);
  assert.throws(() => parseReply(JSON.stringify({ jsonrpc: "2.0", id: 1 })), /no result/);
});

test("sends the key as a header only when set, and maps HTTP failures", async () => {
  const calls: RequestInit[] = [];
  const reply = (status: number, body: string) => (async (_url: unknown, init?: RequestInit) => { calls.push(init!); return new Response(body, { status }); }) as typeof fetch;
  assert.equal(await callExa("web_search_exa", { query: "q" }, { fetch: reply(200, ok("hi")) }), "hi");
  await callExa("web_search_exa", { query: "q" }, { fetch: reply(200, ok("hi")), apiKey: "k" });
  assert.equal((calls[0].headers as Record<string, string>)["x-api-key"], undefined);
  assert.equal((calls[1].headers as Record<string, string>)["x-api-key"], "k");
  assert.deepEqual(JSON.parse(calls[0].body as string).params, { name: "web_search_exa", arguments: { query: "q" } });
  await assert.rejects(callExa("t", {}, { fetch: reply(429, "") }), /EXA_API_KEY/);
  await assert.rejects(callExa("t", {}, { fetch: reply(502, "bad gateway") }), /HTTP 502/);
});
