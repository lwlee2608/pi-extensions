import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("presence limits and tab switches preserve sign-in and allow logout to finish", async () => {
  const login = { hidden: true, origin: "https://relay.example.test" };
  const section = { hidden: true };
  const button = { onclick: async () => {} };
  const account = { textContent: "" };
  let computers: unknown[] = [];
  const ul = { replaceChildren(...items: unknown[]) { computers = items; } };
  const elements = { "#login": login, section, button, ul, "#account": account, "#empty": {}, "#status": {} };
  let refresh!: () => Promise<void>;
  let poll!: () => Promise<void>;
  let visibility: (() => Promise<void>) | undefined;
  let response: Response | Promise<Response> = new Response(null, { status: 429 });
  const document = {
    visibilityState: "visible",
    addEventListener(name: string, fn: () => Promise<void>) { if (name === "visibilitychange") visibility = fn; },
    querySelector: (key: keyof typeof elements) => elements[key], createElement: () => ({}),
  };
  const requests: AbortSignal[] = [];
  runInNewContext(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"), {
    document,
    window: { addEventListener: (_: string, fn: typeof refresh) => { refresh = fn; } },
    fetch: async (_: string, { signal }: RequestInit) => { requests.push(signal!); return response; },
    AbortController, clearTimeout() {},
    setTimeout(fn: typeof poll, ms: number) { if (ms === 4000) poll = fn; },
  });
  const success = () => Response.json({ account: { login: "A" }, computers: ["desktop"] });
  async function check(reply: Response, signedIn: boolean, run = refresh) {
    response = reply;
    await run();
    assert.equal(account.textContent, signedIn ? "Signed in as @A" : "");
    assert.equal(login.hidden, signedIn);
    assert.equal(section.hidden, !signedIn);
    assert.equal(computers.length, reply.ok ? 1 : 0);
  }
  const limited = (signedIn: boolean) => Response.json({ account: signedIn ? { login: "A" } : null }, { status: 429 });
  await check(limited(true), true);
  response = new Response(null, { status: 204 });
  await button.onclick();
  assert.equal(section.hidden, true);
  assert.equal(login.hidden, false);
  await check(limited(false), false);
  await check(new Response(null, { status: 429 }), false);
  await check(success(), true);
  await check(new Response(null, { status: 429 }), true, poll);
  await check(limited(true), true);
  await check(limited(false), false);
  await check(success(), true);
  response = new Response(null, { status: 429 });
  await button.onclick();
  assert.equal(section.hidden, false);
  assert.equal(login.hidden, true);
  assert.equal(account.textContent, "Signed in as @A");
  response = new Response(null, { status: 204 });
  await button.onclick();
  assert.equal(login.hidden, false);
  assert.equal(section.hidden, true);
  await check(success(), true);
  await check(new Response(null, { status: 401 }), false);

  assert(visibility);
  response = success();
  document.visibilityState = "hidden";
  await visibility();
  assert.equal(login.hidden, false);
  document.visibilityState = "visible";
  await visibility();
  assert.equal(account.textContent, "Signed in as @A");

  function assertPrivate() {
    assert.equal(account.textContent, "");
    assert.equal(section.hidden, true);
    assert.equal(computers.length, 0);
  }
  let finish!: (value: Response) => void;
  for (const resume of [visibility, refresh]) {
    response = new Promise<Response>(resolve => { finish = resolve; });
    const pending = resume();
    assertPrivate();
    const before = requests.length;
    await button.onclick();
    assert.equal(requests.length, before);
    finish(new Response(null, { status: 503 }));
    await pending;
    assertPrivate();
    await check(success(), true, poll);
    response = Response.json({ account: { login: "B" }, computers: ["laptop"] });
    const switched = resume();
    assertPrivate();
    await switched;
    assert.equal(account.textContent, "Signed in as @B");
    assert.equal((computers[0] as { textContent: string }).textContent, "Computer laptop");
    await check(success(), true);
  }
  response = new Promise<Response>(resolve => { finish = resolve; });
  const signingOut = button.onclick();
  const count = requests.length;
  response = success();
  await visibility();
  await refresh();
  assertPrivate();
  await button.onclick();
  assert.equal(requests.length, count);
  assert.equal(requests.at(-1)?.aborted, false);
  finish(new Response(null, { status: 204 }));
  await signingOut;
  assert.equal(login.hidden, false);
  await visibility();
  assert.equal(account.textContent, "Signed in as @A");
});
