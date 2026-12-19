import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

test("acceptance locks both response actions until the questionnaire changes, even on reconnect", () => {
  const source = buildSync({ entryPoints: ["web/control.js"], bundle: true, write: false, globalName: "control" }).outputFiles[0].text;
  const node = () => ({ children: [] as any[], disabled: false, append(...items: unknown[]) { this.children.push(...items); },
    replaceChildren() { this.children = []; }, querySelector: () => ({}), setAttribute() {} });
  const questions = node(), delivery = { textContent: "" };
  const document = { createElement: node, querySelector: (key: string) => key === "#questions" ? questions : key === "#delivery" ? delivery : node() };
  const control = runInNewContext(`${source}\ncontrol`, { document, TextEncoder, crypto, setTimeout() {}, clearTimeout() {} });
  const session = { selected: "desk" };
  function update(status: string, id = "first") {
    const grant = { id: "grant", issued: 1, until: 2, response: { id: "request", questionnaire: "first", status } };
    control.updateControl(session, grant, true, {}, {}, "", { id, questions: [] });
    return questions.children[0];
  }
  for (const status of ["rejected", "uncertain"]) assert(!update(status).disabled);
  assert(update("pending").disabled);
  for (const reconnect of [false, true]) {
    if (reconnect) {
      control.clearControl();
      Object.assign(session, { interrupted: { grant: "grant", response: "local-request", questionnaire: "first" } });
      update("rejected");
      assert.match(delivery.textContent, /Delivery uncertain/, "a different window's rejection does not settle our request");
    }
    const form = update("accepted");
    assert(form.disabled);
    // Even a queued event reaching the handler cannot replace acceptance.
    form.children.at(-1).onclick();
    assert.match(delivery.textContent, /Pi accepted the response/);
  }
  assert(!update("accepted", "next").disabled);
  assert.equal(delivery.textContent, "");
  control.clearControl();
  Object.assign(session, { interrupted: { grant: "grant", response: "local-request", questionnaire: "first" } });
  const response = { id: "other-window", questionnaire: "first", status: "accepted" };
  control.updateControl(session, { id: "grant", issued: 1, until: 2, response }, true, {}, {}, "", undefined);
  assert.match(delivery.textContent, /Pi accepted the response/, "acceptance also wins when it arrives with closure");
});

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
  let interruptions = 0;
  const phone = { loginChanged() {}, suspend() { interruptions++; }, presence() {}, attach() {} };
  const requests: AbortSignal[] = [];
  const posts: string[] = [];
  let logoutReply: Response | Promise<Response> = new Response(null, { status: 204 });
  runInNewContext(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"), {
    document,
    window: { phone, addEventListener: (name: string, fn: typeof refresh) => { if (name === "pageshow") refresh = fn; } },
    fetch: async (url: string, { signal, method }: RequestInit) => {
      requests.push(signal!);
      if (method !== "POST") return response;
      posts.push(url);
      return logoutReply;
    },
    AbortController, clearTimeout() {},
    setTimeout(fn: typeof poll, ms: number) { if (ms === 4000) poll = fn; },
  });
  const success = () => Response.json({ account: { id: 1, login: "A" }, computers: ["desktop"] });
  const switchedAccount = () => Response.json({ account: { id: 2, login: "B" }, computers: ["laptop"] });
  async function check(reply: Response, signedIn: boolean, run = refresh) {
    response = reply;
    await run();
    assert.equal(account.textContent, signedIn ? "Signed in as @A" : "");
    assert.equal(login.hidden, signedIn);
    assert.equal(section.hidden, !signedIn);
    assert.equal(computers.length, reply.ok ? 1 : 0);
  }
  const limited = (signedIn: boolean) => Response.json({ account: signedIn ? { id: 1, login: "A" } : null }, { status: 429 });
  await check(limited(true), true);
  response = new Response(null, { status: 401 });
  await button.onclick();
  assert.equal(posts.at(-1), `${login.origin}/v1/logout?account=1`);
  assert.equal(section.hidden, true);
  assert.equal(login.hidden, false);
  await check(limited(false), false);
  await check(new Response(null, { status: 429 }), false);
  await check(success(), true);
  const baseline = interruptions;
  await check(limited(true), true, poll);
  assert.equal(interruptions, baseline, "a rate-limited poll for the same account keeps the chat open");
  await check(new Response(null, { status: 429 }), true, poll);
  assert(interruptions > baseline, "unverified presence still suspends the chat");
  await check(limited(true), true);
  await check(limited(false), false);
  await check(success(), true);
  logoutReply = new Response(null, { status: 503 });
  await button.onclick();
  assert.equal(section.hidden, false);
  assert.equal(login.hidden, true);
  assert.equal(account.textContent, "Signed in as @A");
  logoutReply = new Response(null, { status: 204 });
  response = new Response(null, { status: 401 });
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
    response = switchedAccount();
    const switched = resume();
    assertPrivate();
    await switched;
    assert.equal(account.textContent, "Signed in as @B");
    assert.equal((computers[0] as { textContent: string }).textContent, "Computer laptop");
    await check(success(), true);
  }
  // Another window switched the cookie before A's logout reached the relay.
  response = new Promise<Response>(resolve => { finish = resolve; });
  const latePoll = poll();
  response = switchedAccount();
  logoutReply = new Response(null, { status: 409 });
  const before = posts.length;
  await button.onclick();
  assert.deepEqual(posts.slice(before), [`${login.origin}/v1/logout?account=1`]);
  finish(success());
  await latePoll;
  assert.equal(account.textContent, "Signed in as @B");

  // Quota limits may also mask a mismatch. Never retry the POST with the new ID.
  logoutReply = new Response(null, { status: 429 });
  response = limited(true);
  await button.onclick();
  assert.equal(account.textContent, "Signed in as @A");
  assert.equal(posts.length, before + 2);
  response = switchedAccount();
  await poll();

  // B's logout succeeded, but another window logged into A before the reply arrived.
  logoutReply = new Promise<Response>(resolve => { finish = resolve; });
  const signingOut = button.onclick();
  assert.equal(posts.at(-1), `${login.origin}/v1/logout?account=2`);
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
  assert.equal(login.hidden, true);
  assert.equal(account.textContent, "Signed in as @A");
});
