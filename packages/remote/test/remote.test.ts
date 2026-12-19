import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import test from "node:test";
import WebSocket from "ws";
import { challenge, secret } from "../src/auth.ts";
import { fixture } from "./fixture.ts";

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  server.close();
  return address.port;
}

test("local accounts, sign-in boundaries, limits and logout", async t => {
  const { origin, app, servers } = fixture(await port(), await port(), await port());
  const home = mkdtempSync("/tmp/pi-remote-");
  const env = { HOME: home, PI_REMOTE_RELAY: origin };
  const sockets: WebSocket[] = [];
  const helper = spawn(process.execPath, ["src/terminal.ts", "login"], { env });
  t.after(() => {
    helper.kill();
    for (const ws of sockets) ws.terminate();
    for (const server of servers) server.close();
    rmSync(home, { recursive: true, force: true });
  });
  helper.stderr.pipe(process.stderr);
  const output = helper.stdout[Symbol.asyncIterator]();
  async function until(pattern: RegExp) {
    let text = "";
    while (!pattern.test(text)) {
      const { value, done } = await output.next();
      assert(!done, `Helper stopped: ${text}`);
      text += value;
    }
    return text;
  }
  async function signin(login: string, url = `${origin}/login`, checkState = false) {
    const start = await fetch(url, { redirect: "manual" });
    assert.equal(start.status, 302);
    const cookie = start.headers.get("set-cookie")!.split(";")[0];
    const page = await fetch(start.headers.get("location")!);
    const callback = (await page.text()).match(new RegExp(`href="([^"]+code=${login})"`))![1];
    if (checkState) assert.equal((await fetch(callback)).status, 400);
    const request = () => fetch(callback, { redirect: "manual", headers: { cookie } });
    const result = await request();
    if (checkState) assert.equal((await request()).status, 400);
    if (url.includes("?terminal")) return (await result.text()).trim().split("\n").at(-1)!;
    assert.equal(result.headers.get("location"), app);
    return result.headers.getSetCookie().find(c => c.startsWith("pi-session="))!.split(";")[0];
  }
  const api = (cookie: string, path = "me", from = app) => fetch(`${origin}/v1/${path}`, {
    method: path.startsWith("logout") ? "POST" : "GET", headers: { cookie, origin: from },
  });
  const run = (action: string) => spawnSync(process.execPath, ["src/terminal.ts", action], { env, timeout: 3000 });
  const url = (await until(/Paste/)).match(/http:\/\/\S+/)![0];
  assert.equal(statSync(`${home}/.pi-remote`).mode & 0o777, 0o700);
  assert.equal(run("login").status, 1, "only one helper can own the private socket");
  const a = await signin("A", undefined, true);
  const b = await signin("B");
  assert.equal((await api(a, "logout?account=1", "https://other.test")).status, 401);
  for (const path of ["logout", "logout?account=1", "logout?account=2&account=1"]) {
    const stale = await api(b, path);
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.has("set-cookie"), false);
    assert.equal((await (await api(b)).json()).account.login, "B");
  }
  const old = await signin("A");
  const delayed = await api(old, "logout?account=1");
  const replacement = await signin("B");
  assert.equal(delayed.status, 204);
  assert.equal(delayed.headers.has("set-cookie"), false, "a delayed logout must not erase a newer login");
  assert.equal((await api(old, "logout?account=1")).status, 401);
  assert.equal((await (await api(replacement)).json()).account.login, "B");
  helper.stdin.write(`${await signin("A", url)}\n`);
  const signedIn = await until(/is online/);
  const { account, computers } = await (await api(a)).json();
  assert.deepEqual(account, { id: 1, login: "A" });
  assert.equal(computers.length, 1);
  const [id] = computers;
  assert(signedIn.includes(`@A. Computer ${id.slice(0, 8)}`));
  assert.deepEqual((await (await api(b)).json()).computers, []);
  assert.equal((await api(a, `computers/${id}`)).status, 200);
  assert.equal((await api(b, `computers/${id}`)).status, 404);

  function phone(cookie: string, originHeader = app, target = id) {
    const ws = new WebSocket(`${origin.replace("http:", "ws:")}/v1/phones/${target}`, { headers: { cookie, origin: originHeader } });
    ws.on("error", () => {});
    sockets.push(ws);
    return ws;
  }
  await assert.rejects(once(phone(a, "https://elsewhere.test"), "open"), /401/);
  await assert.rejects(once(phone(b), "open"), /404/);
  const current = await signin("A");
  const browser = phone(current);
  const [hello] = await once(browser, "message");
  assert.deepEqual(Object.keys(JSON.parse(hello.toString())).sort(), ["challenge", "key"]);
  // Both fit the phone input cap. Escaping quotes or expanding binary data
  // to UTF-8 pushes the serialized envelope over the helper's receive cap.
  for (const data of ['"'.repeat(2048), Buffer.alloc(1600, 0xff)]) {
    const oversized = phone(a);
    await once(oversized, "message");
    const closed = once(oversized, "close");
    oversized.send(data);
    await closed;
    const next = phone(a);
    await once(next, "message");
    next.terminate();
    assert.equal(browser.readyState, WebSocket.OPEN);
    assert.deepEqual((await (await api(a)).json()).computers, [id]);
  }
  const disconnected = once(browser, "close");
  assert.equal((await api(current, "logout?account=1")).status, 204);
  await disconnected;
  await assert.rejects(once(phone(current), "open"), /401/);

  function connect(code: string, verifier: string) {
    const ws = new WebSocket(`${origin.replace("http:", "ws:")}/v1/computer`, {
      headers: { Authorization: `Bearer ${code}.${verifier}` },
    });
    ws.on("error", () => {});
    sockets.push(ws);
    return ws;
  }
  async function ticket() {
    const verifier = secret();
    const code = await signin("B", `${origin}/login?terminal=${challenge(verifier)}`);
    return { code, verifier };
  }
  const { code, verifier } = await ticket();
  await assert.rejects(once(connect(code, secret()), "open"), /401/);
  const first = connect(code, verifier);
  await once(first, "open");
  await assert.rejects(once(connect(code, verifier), "open"), /401/);
  const hosts = [first];
  for (let i = 1; i <= 8; i++) {
    const { code, verifier } = await ticket();
    const computer = connect(code, verifier);
    const open = once(computer, "open");
    if (i === 8) await assert.rejects(open, /429/);
    else { await open; hosts.push(computer); }
  }
  // Each helper can stream at its normal sustained rate. A burst beyond a
  // single helper's own limit must disconnect only that helper.
  const frame = JSON.stringify({ id: secret(), message: { ct: "snapshot" } });
  const ids = (await (await api(b)).json()).computers;
  async function stream(ws: WebSocket, index: number) {
    const connected = once(ws, "message");
    const viewer = phone(b, app, ids[index]);
    const route = JSON.parse((await connected)[0].toString()).id;
    const delivered = once(viewer, "message");
    for (let i = 0; i < 1199; i++) ws.send(frame);
    ws.send(JSON.stringify({ id: route, message: "latest" }));
    assert.equal((await delivered)[0].toString(), '"latest"');
  }
  await Promise.all(hosts.slice(0, 2).map(stream));
  const closed = once(first, "close");
  for (let i = 0; i < 601; i++) first.send(frame);
  await closed;
  assert.equal(hosts[1].readyState, WebSocket.OPEN);
  hosts[1].send("not a presence message");
  await once(hosts[1], "close");
  // Poll for a full minute at 16 viewers per computer, including foreground
  // refreshes. Even hitting the presence limit must not prevent a reconnect.
  const viewers = Array.from({ length: 16 }, () => phone(b, app, ids[2]));
  await Promise.all(viewers.map(viewer => once(viewer, "open")));
  for (let i = 0; i < 8 * 16 * 15; i++) {
    const poll = await api(b);
    assert.equal(poll.status, 200);
    await poll.text();
  }
  for (let i = 0; i < 8 * 16 * 5; i++) await (await api(b)).text();
  const limited = await api(b);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { account: { login: "B", id: 2 } });
  assert(viewers.every(viewer => viewer.readyState === WebSocket.OPEN));
  await once(phone(b, app, ids[3]), "open");
  for (let i = 0; i < 240; i++) await (await api(b, `computers/${ids[3]}`)).text();
  for (let i = 0; i < 90; i++) await api("");
  const anonymous = await api("");
  assert.equal(anonymous.status, 429);
  assert.deepEqual(await anonymous.json(), { account: null });
  assert.deepEqual((await (await api(a)).json()).computers, [id]);
  assert.equal((await api(b, "logout?account=1")).status, 429);
  assert.equal((await api(b, "logout?account=2")).status, 204);
  assert.deepEqual(await (await api(b)).json(), { account: null });
  const exited = once(helper, "exit");
  const logout = run("logout");
  assert.equal(logout.status, 0, logout.stderr.toString());
  await exited;
  assert.deepEqual((await (await api(a)).json()).computers, []);
  assert.equal((await api(a, `computers/${id}`)).status, 404);
  assert.equal((await api(a, "logout?account=1")).status, 204);
  assert.notEqual((await api(a)).status, 200);
});

test("HTTP logout revokes only a proven same-account rotation still in transit", async t => {
  const { origin, app, servers } = fixture(await port(), await port(), await port());
  t.after(() => { for (const server of servers) server.close(); });
  async function issue(login: string, previous = "") {
    const start = await fetch(`${origin}/login`, { redirect: "manual", headers: { cookie: previous } });
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const binding = start.headers.get("set-cookie")!.split(";")[0];
    const result = await fetch(`${origin}/callback?state=${state}&code=${login}`, {
      redirect: "manual", headers: { cookie: `${binding}; ${previous}` },
    });
    assert.equal(result.status, 303);
    const token = result.headers.getSetCookie().find(c => c.startsWith("pi-session="))!.split(";")[0];
    return { binding, token };
  }
  const me = (cookie: string) => fetch(`${origin}/v1/me`, { headers: { origin: app, cookie } });
  const logout = (cookie: string, query = "account=1", from = app) => fetch(`${origin}/v1/logout?${query}`, {
    method: "POST", headers: { origin: from, cookie },
  });
  const old = await issue("A");
  const held = await issue("A", old.token);
  const other = await issue("A");
  const switched = await issue("B", other.token);
  const proof = `${old.token}; ${held.binding}`;
  assert.equal((await me(old.token)).status, 401);
  for (const denied of [
    logout(old.token), logout(held.binding), logout(`${other.token}; ${held.binding}`),
    logout(proof, ""), logout(proof, "account=2"), logout(proof, "account=1&account=1"),
    logout(proof, "account=1", "https://other.test"), logout(`${other.token}; ${switched.binding}`, "account=2"),
  ]) assert.equal((await denied).status, 401);
  assert.equal((await me(held.token)).status, 200);
  const result = await logout(`${proof}; ${switched.binding}`);
  assert.equal(result.status, 204);
  assert.equal(result.headers.has("set-cookie"), false);
  assert.equal((await me(held.token)).status, 401, "delayed rotation cookie cannot restore access");
  assert.equal((await logout(proof)).status, 401);
  assert.equal((await me(switched.token)).status, 200);
});

test("browser session limits isolate accounts and allow rotation, logout and expiry", async t => {
  const { origin, app, servers } = fixture(await port(), await port(), await port());
  t.after(() => { for (const server of servers) server.close(); });
  async function signin(login: string, previous = "") {
    const start = await fetch(`${origin}/login`, { redirect: "manual", headers: { cookie: previous } });
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const binding = start.headers.get("set-cookie")!.split(";")[0];
    const result = await fetch(`${origin}/callback?state=${state}&code=${login}`, {
      redirect: "manual", headers: { cookie: [binding, previous].join("; ") },
    });
    if (result.status === 429) return null;
    assert.equal(result.status, 303);
    return result.headers.getSetCookie().find(c => c.startsWith("pi-session="))!.split(";")[0];
  }
  const me = (cookie: string) => fetch(`${origin}/v1/me`, { headers: { cookie, origin: app } });
  const results = await Promise.all(Array.from({ length: 9 }, () => signin("A")));
  const sessions = results.filter(s => s !== null);
  assert.equal(sessions.length, 8);
  const b = await signin("B");
  assert(b);
  assert.equal(await signin("A", b), null);
  assert.equal((await me(b)).status, 200);
  const rotated = await signin("A", sessions[0]);
  assert(rotated);
  assert.equal((await me(sessions[0])).status, 401);
  assert.equal((await me(rotated)).status, 200);
  assert.equal(await signin("A", sessions[0]), null, "revoked tokens cannot claim a replacement slot");
  const logout = await fetch(`${origin}/v1/logout?account=1`, { method: "POST", headers: { cookie: rotated, origin: app } });
  assert.equal(logout.status, 204);
  assert(await signin("A"));
  assert.equal(await signin("A"), null);
  const expired = Date.now() + 86400001;
  t.mock.method(Date, "now", () => expired);
  assert.equal((await me(sessions[1])).status, 401);
  assert(await signin("A"), "expired slots are available before periodic cleanup");
});

test("overlapping browser and terminal sign-ins use independent, bounded cookie bindings", async t => {
  const { origin, servers } = fixture(await port(), await port(), await port());
  t.after(() => { for (const server of servers) server.close(); });
  const jar = new Map<string, string>();
  const cookies = () => [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
  function apply(response: Response) {
    for (const header of response.headers.getSetCookie()) {
      const [key, value] = header.split(";")[0].split("=");
      if (value) jar.set(key, value);
      else jar.delete(key);
    }
  }
  const login = (query = "") => fetch(`${origin}/login${query}`, { redirect: "manual", headers: { cookie: cookies() } });
  async function start(query = "") {
    const response = await login(query);
    assert.equal(response.status, 302);
    assert.match(response.headers.get("set-cookie")!, /Max-Age=300; HttpOnly; SameSite=Lax/);
    apply(response);
    const state = new URL(response.headers.get("location")!).searchParams.get("state");
    return (cookie = cookies()) => fetch(`${origin}/callback?state=${state}&code=A`, { redirect: "manual", headers: { cookie } });
  }
  for (const reverse of [false, true]) {
    const browser = await start();
    const terminal = await start(`?terminal=${challenge(secret())}`);
    const [a, b] = [...jar].filter(([name]) => name !== "pi-session");
    assert(b, "starting a second flow must not replace the first");
    assert.equal((await browser(`${a[0]}=${b[1]}`)).status, 400);
    assert.equal((await terminal("")).status, 400);
    const both = cookies();
    for (const callback of reverse ? [terminal, browser] : [browser, terminal]) {
      const result = await callback();
      assert.equal(result.status, callback === browser ? 303 : 200);
      apply(result);
      assert.equal((await callback(both)).status, 400);
    }
    assert.deepEqual([...jar.keys()], ["pi-session"]);
  }
  const first = await start();
  for (let i = 1; i < 8; i++) await start();
  assert.equal((await login()).status, 429);
  const expired = Date.now() + 301000;
  t.mock.method(Date, "now", () => expired);
  assert.equal((await first()).status, 400);
});

test("shared IP limits do not strand pending browser or terminal sign-ins", async t => {
  const { origin, app, servers } = fixture(await port(), await port(), await port());
  t.after(() => { for (const server of servers) server.close(); });
  const login = (query = "") => fetch(`${origin}/login${query}`, { redirect: "manual" });
  async function pending(query = "") {
    const start = await login(query);
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const binding = start.headers.get("set-cookie")!.split(";")[0];
    return (cookie = binding) => fetch(`${origin}/callback?state=${state}&code=A`, { redirect: "manual", headers: { cookie } });
  }
  const browser = await pending();
  for (let i = 0; i < 90; i++) await fetch(`${origin}/v1/me`);
  assert.equal((await fetch(`${origin}/v1/me`)).status, 429);
  const terminal = await pending(`?terminal=${challenge(secret())}`);
  for (let i = 0; i < 30; i++) await login();
  assert.equal((await login()).status, 429);
  assert.equal((await browser("wrong-cookie")).status, 429);
  const result = await browser();
  assert.equal(result.headers.get("location"), app);
  assert.equal((await browser()).status, 429);
  assert.match(await (await terminal()).text(), /Signed in as @A/);
  assert.equal((await terminal()).status, 429);
});

test("production checks browser cookie compatibility before loading GitHub credentials", () => {
  function startup(app: string, relay: string) {
    const child = spawnSync(process.execPath, ["src/production.ts"], {
      env: { PI_REMOTE_APP: app, PI_REMOTE_RELAY: relay }, timeout: 3000,
    });
    assert.equal(child.status, 1);
    return child.stderr.toString();
  }
  const valid = /GitHub OAuth credentials required/;
  const invalid = /separate same-site/;
  assert.match(startup("https://app.example.co.uk", "https://relay.example.co.uk"), valid);
  assert.match(startup("https://a.github.io", "https://relay.a.github.io:8443"), valid);
  assert.match(startup("https://app.example.co.uk", "https://relay.other.co.uk"), invalid);
  assert.match(startup("https://a.github.io", "https://b.github.io"), invalid);
  assert.match(startup("https://a.example.com", "https://a.example.com:8443"), invalid);
  assert.match(startup("https://app.example.com.", "https://relay.example.com"), invalid);
  assert.match(startup("https://127.0.0.1", "https://127.0.0.2"), invalid);
  assert.match(startup("http://app.example.com", "https://relay.example.com"), /Expected HTTPS origin/);
});

test("production refuses fixture settings regardless of NODE_ENV", () => {
  const child = spawnSync(process.execPath, ["src/production.ts"], { env: { PI_REMOTE_FIXTURE: "1", NODE_ENV: "development" }, timeout: 3000 });
  assert.equal(child.status, 1);
  assert.match(child.stderr.toString(), /Local identity fixture forbidden/);
});
