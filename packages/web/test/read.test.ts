import assert from "node:assert/strict";
import test from "node:test";
import { isPrivate, pageSize, privateAddress, read, type Lookup } from "../src/read.ts";

const exaUrl = "https://mcp.exa.ai/mcp";
const exaOk = (text: string) => new Response(`data: ${JSON.stringify({ result: { content: [{ type: "text", text }] } })}\n`);
const exaFail = (text: string) => new Response(`data: ${JSON.stringify({ result: { content: [{ type: "text", text }], isError: true } })}\n`);
const publicLookup: Lookup = async () => ["93.184.215.14"];

function router(routes: Record<string, () => Response>) {
  const seen: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route();
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

test("treats loopback, private ranges, and local names as private", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.1.1", "100.100.1.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:7f00:1"]) assert.ok(privateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.ok(!privateAddress(ip), ip);
  const never: Lookup = async () => { throw new Error("no lookup expected"); };
  for (const url of ["http://localhost:3000/", "http://[::1]:8080/", "http://intranet/", "http://printer.local/", "http://printer.local./", "http://api.corp.internal/"]) {
    assert.ok(await isPrivate(new URL(url), never), url);
  }
  assert.ok(await isPrivate(new URL("https://git.example.com/"), async () => ["10.0.0.5"]));
  assert.ok(!(await isPrivate(new URL("https://example.com/"), publicLookup)));
  assert.ok(await isPrivate(new URL("https://vpn-only.example.com/"), async () => []));
});

test("reads private pages directly and never sends them to Exa", async () => {
  const { fetch, seen } = router({ "http://localhost:3000/": () => new Response("<h1>dev</h1>", { headers: { "content-type": "text/html" } }) });
  const out = await read("http://localhost:3000/", 0, { fetch });
  assert.deepEqual(seen, ["http://localhost:3000/"]);
  assert.equal(out.source, "direct");
  assert.equal(out.text, "<h1>dev</h1>");
});

test("reads public pages through Exa and pages long text by offset", async () => {
  const long = "a".repeat(pageSize) + "b".repeat(10);
  let maxCharacters = 0;
  let urls: string[] = [];
  const fetch = (async (_input: unknown, init?: RequestInit) => {
    ({ maxCharacters, urls } = JSON.parse(init!.body as string).params.arguments);
    return exaOk(long);
  }) as typeof globalThis.fetch;
  const first = await read("https://example.com/doc#key=secret", 0, { fetch, lookup: publicLookup });
  assert.deepEqual(urls, ["https://example.com/doc"]);
  assert.equal(maxCharacters, pageSize + 1);
  assert.equal(first.source, "exa");
  assert.ok(first.more);
  assert.match(first.text, new RegExp(`offset=${pageSize} for more`));
  const second = await read("https://example.com/doc", pageSize, { fetch, lookup: publicLookup });
  assert.equal(maxCharacters, pageSize * 2 + 1);
  assert.equal(second.text, "b".repeat(10));
  assert.ok(!second.more);
  const past = await read("https://example.com/doc", pageSize * 3, { fetch, lookup: publicLookup });
  assert.match(past.text, /No content at offset/);
});

test("falls back to a direct fetch when Exa fails, says why, and keeps later pages raw until Exa reads it again", async () => {
  let exaWorks = false;
  const { fetch, seen } = router({
    [exaUrl]: () => exaWorks ? exaOk("markdown") : exaFail("Error fetching URL(s): https://example.com/: CRAWL_FAILED"),
    "https://example.com/": () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
  });
  const rawUrls = new Set<string>();
  const out = await read("https://example.com/", 0, { fetch, lookup: publicLookup, rawUrls });
  assert.deepEqual(seen, [exaUrl, "https://example.com/"]);
  assert.equal(out.source, "direct");
  assert.match(out.text, /^\[Exa could not read this page \(Error fetching URL\(s\): https:\/\/example.com\/: CRAWL_FAILED\)\. Showing the raw response\.\]/);
  assert.match(out.text, /\{"ok":true\}$/);
  const next = await read("https://example.com/", 1, { fetch, lookup: publicLookup, rawUrls });
  assert.deepEqual(seen, [exaUrl, "https://example.com/", "https://example.com/"]);
  assert.equal(next.text, '"ok":true}');
  exaWorks = true;
  assert.equal((await read("https://example.com/", 2, { fetch, lookup: publicLookup, rawUrls })).text, 'ok":true}');
  const fresh = await read("https://example.com/", 0, { fetch, lookup: publicLookup, rawUrls });
  assert.equal(fresh.source, "exa");
  assert.ok(!rawUrls.has("https://example.com/"));
});

test("restarts at the top of the raw response when Exa fails partway through a page it served", async () => {
  const { fetch } = router({
    [exaUrl]: () => exaFail("CRAWL_FAILED"),
    "https://example.com/": () => new Response("raw", { headers: { "content-type": "text/plain" } }),
  });
  const out = await read("https://example.com/", 1, { fetch, lookup: publicLookup, rawUrls: new Set() });
  assert.match(out.text, /restarts from the top of the raw response\.\]\n\nraw$/);
});

test("reports both errors when Exa and the direct fetch fail", async () => {
  const { fetch } = router({
    [exaUrl]: () => exaFail("CRAWL_FAILED"),
    "https://example.com/file.pdf": () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }),
  });
  await assert.rejects(read("https://example.com/file.pdf", 0, { fetch, lookup: publicLookup }), /CRAWL_FAILED[\s\S]*application\/pdf/);
});

test("follows redirects but refuses a public page that redirects to a private address", async () => {
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const { fetch, seen } = router({
    [exaUrl]: () => exaFail("CRAWL_FAILED"),
    "https://example.com/a": redirect("/b"),
    "https://example.com/b": () => new Response("final", { headers: { "content-type": "text/plain" } }),
    "https://example.com/evil": redirect("http://127.0.0.1:8080/admin"),
  });
  const out = await read("https://example.com/a", 0, { fetch, lookup: publicLookup });
  assert.match(out.text, /final$/);
  await assert.rejects(read("https://example.com/evil", 0, { fetch, lookup: publicLookup }), /redirects to a private address \(127\.0\.0\.1:8080\)/);
  assert.ok(!seen.includes("http://127.0.0.1:8080/admin"));
});

test("rejects bad URLs before any network call", async () => {
  const { fetch, seen } = router({});
  await assert.rejects(read("not a url", 0, { fetch }), /Invalid URL/);
  await assert.rejects(read("file:///etc/passwd", 0, { fetch }), /Only http and https/);
  await assert.rejects(read("https://user:secret@example.com/", 0, { fetch }), error => /not supported/.test((error as Error).message) && !/secret/.test((error as Error).message));
  assert.deepEqual(seen, []);
});
