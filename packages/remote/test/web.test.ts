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
    AbortController, setTimeout() {}, clearTimeout() {},
  });
  const success = () => Response.json({ account: { login: "A" }, computers: ["desktop"] });
  async function check(reply: Response, signedIn: boolean) {
    response = reply;
    await refresh();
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
  await check(new Response(null, { status: 429 }), true);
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

  let finish!: (value: Response) => void;
  response = new Promise<Response>(resolve => { finish = resolve; });
  const signingOut = button.onclick();
  const count = requests.length;
  response = success();
  await visibility();
  await refresh();
  await button.onclick();
  assert.equal(requests.length, count);
  assert.equal(requests.at(-1)?.aborted, false);
  finish(new Response(null, { status: 204 }));
  await signingOut;
  assert.equal(login.hidden, false);
  await visibility();
  assert.equal(account.textContent, "Signed in as @A");
});
