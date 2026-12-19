import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { github } from "../src/github.ts";
import { authentication, challenge, secret } from "../src/auth.ts";

test("disconnect during identity lookup consumes state but issues no ticket or browser session", async t => {
  const origin = "https://relay.example.test";
  const account = { id: 1, login: "A" };
  const auth = authentication({ authorize: state => state, identify: async () => account }, origin, true);
  const req = new IncomingMessage(new Socket());
  t.after(() => req.socket.destroy());
  async function callback(previous = "", abandoned = false, terminal = false) {
    req.headers.cookie = previous;
    const start = new ServerResponse(req);
    const url = new URL(origin);
    if (terminal) url.searchParams.set("terminal", challenge(secret()));
    auth.login(url, req, start);
    url.searchParams.set("state", String(start.getHeader("location")));
    url.searchParams.set("code", "fixture");
    req.headers.cookie = `${String(start.getHeader("set-cookie")).split(";")[0]}; ${previous}`;
    const res = new ServerResponse(req);
    const completion = auth.callback(url, req, res, () => true);
    if (abandoned) res.destroy();
    await completion;
    if (abandoned) {
      assert.equal(res.writableEnded, false, "no ticket or redirect sent after disconnect");
      assert.doesNotMatch(String(res.getHeader("set-cookie")), /pi-session=/);
      const replay = new ServerResponse(req);
      await auth.callback(url, req, replay, () => true);
      assert.equal(replay.statusCode, 400);
    }
    return res;
  }
  const initial = await callback();
  const session = String(initial.getHeader("set-cookie")).match(/__Host-pi-session=[\w-]+/)![0];
  await callback(session, true);
  assert.deepEqual(auth.browser(req), account);
  await callback("", true);
  await callback("", true, true);
  for (let i = 1; i < 8; i++) assert.equal((await callback()).statusCode, 303);
  assert.equal((await callback()).statusCode, 429);
});

test("browser callbacks cannot restore logged-out, expired or replaced sessions", async t => {
  const origin = "https://relay.example.test";
  const socket = new Socket();
  t.after(() => socket.destroy());
  let release!: () => void;
  const auth = authentication({
    authorize: state => state,
    async identify(code) {
      if (code === "slow") await new Promise<void>(resolve => { release = resolve; });
      return { id: code === "B" ? 2 : 1, login: code };
    },
  }, origin, true);
  function request(cookie: string) {
    const req = new IncomingMessage(socket);
    req.headers.cookie = cookie;
    return req;
  }
  function start(previous = "", jar = new Map<string, string>(), terminal = false) {
    const req = request([previous, ...jar.values()].filter(Boolean).join("; "));
    const res = new ServerResponse(req);
    const url = new URL(origin);
    if (terminal) url.searchParams.set("terminal", challenge(secret()));
    auth.login(url, req, res);
    url.searchParams.set("state", String(res.getHeader("location")));
    const binding = String(res.getHeader("set-cookie")).split(";")[0];
    jar.set(binding.split("=")[0], binding);
    return async (code: string, cookie = previous) => {
      const callback = request(`${binding}; ${cookie}`);
      const reply = new ServerResponse(callback);
      url.searchParams.set("code", code);
      await auth.callback(url, callback, reply, () => true);
      return reply;
    };
  }
  function session(res: ServerResponse) {
    assert.equal(res.statusCode, 303);
    return String(res.getHeader("set-cookie")).match(/__Host-pi-session=[\w-]+/)![0];
  }
  function rejected(res: ServerResponse) {
    assert.equal(res.statusCode, 409);
    assert.doesNotMatch(String(res.getHeader("set-cookie")), /pi-session=/);
  }
  const jar = new Map<string, string>();
  const older = start("", jar)("slow");
  const newer = session(await start("", jar)("B"));
  release();
  rejected(await older);
  assert.equal(auth.browser(request(newer))?.login, "B");

  // Each request left before any of the other first-login cookies arrived.
  const bindings = Array.from({ length: 4 }, () => new Map<string, string>());
  const inFlight = start("", bindings[0])("slow");
  const waiting = start("", bindings[1]);
  const terminal = start("", bindings[2], true);
  const unrelated = start("", bindings[3]);
  const winner = session(await start()("B"));
  const shared = request([winner, ...bindings.slice(0, 3).flatMap(jar => [...jar.values()])].join("; "));
  auth.logout(shared, new ServerResponse(shared));
  release();
  rejected(await inFlight);
  const cancelled = await waiting("A", winner);
  assert.equal(cancelled.statusCode, 400);
  assert.doesNotMatch(String(cancelled.getHeader("set-cookie")), /pi-session=/);
  assert.equal(auth.browser(shared), undefined);
  assert.equal((await terminal("A", winner)).statusCode, 200);
  assert.equal((await unrelated("A")).statusCode, 303);
  assert.equal((await start(winner)("A")).statusCode, 303);

  // Both first-login requests left before cookies arrived, but B's callback
  // sees the competing bindings. Hold A's completed response until after logout.
  const competing = Array.from({ length: 3 }, () => new Map<string, string>());
  const slow = start("", competing[0])("slow");
  const pendingBrowser = start("", competing[1]);
  const pendingTerminal = start("", competing[2], true);
  const pairs = competing.flatMap(jar => [...jar.values()]).join("; ");
  const signedIn = session(await start()("B", pairs));
  release();
  const held = await slow;
  assert.equal((await pendingBrowser("A")).statusCode, 400);
  const signOut = request(`${signedIn}; ${pairs}`);
  auth.logout(signOut, new ServerResponse(signOut));
  rejected(held);
  assert.equal(auth.browser(signOut), undefined);
  assert.equal((await pendingTerminal("A")).statusCode, 200);

  // A's successful response (including the binding deletion) is still in transit.
  // Exercise the first point at which B's browser presents A's binding.
  for (const seen of ["start", "callback", "logout"]) {
    const heldJar = new Map<string, string>();
    const issued = session(await start("", heldJar)("A"));
    const [binding] = heldJar.values();
    const wrong = binding.split("=")[0] + "=" + secret();
    const next = start(seen === "start" ? binding : wrong);
    assert.equal(Boolean(auth.browser(request(issued))), seen !== "start");
    const current = session(await next("B", seen === "callback" ? binding : wrong));
    assert.equal(Boolean(auth.browser(request(issued))), seen === "logout");
    const end = request(`${current}; ${binding}`);
    auth.logout(end, new ServerResponse(end));
    assert.equal(auth.browser(request(issued)), undefined, `late cookie after ${seen}`);
    assert.equal(auth.browser(request(current)), undefined);
    assert.equal(auth.browser(request(newer))?.login, "B");
  }

  const first = session(await start()("A"));
  const beforeLogout = start(first);
  const pending = start(first)("slow");
  const logout = request(first);
  auth.logout(logout, new ServerResponse(logout));
  release();
  rejected(await pending);
  rejected(await beforeLogout("A"));
  assert.equal(auth.browser(logout), undefined);

  // A new flow may start with the now-inert cookie left by logout.
  const fresh = session(await start(first)("A"));
  const delayed = start(fresh)("slow");
  const rotated = session(await start(fresh)("B"));
  release();
  rejected(await delayed);
  assert.equal(auth.browser(request(rotated))?.login, "B");
  const expiring = start(rotated)("slow");
  const expired = Date.now() + 86400001;
  t.mock.method(Date, "now", () => expired);
  release();
  rejected(await expiring);
});

test("GitHub OAuth uses PKCE, exchanges the code server-side and returns only identity", async t => {
  const callback = "https://relay.example.test/callback";
  const provider = github("fixture-client", "fixture-secret", callback);
  const verifier = secret();
  const url = new URL(provider.authorize("state", challenge(verifier)));
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(url.searchParams.get("code_challenge"), challenge(verifier));
  assert.equal(url.searchParams.get("state"), "state");
  assert.equal(url.searchParams.get("redirect_uri"), callback);
  assert(!url.href.includes("fixture-secret"));
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, "error");
    if (url === "https://github.com/login/oauth/access_token") {
      assert.equal(options.method, "POST");
      assert(options.body instanceof URLSearchParams);
      assert.equal(options.body.get("code_verifier"), verifier);
      assert.equal(options.body.get("client_secret"), "fixture-secret");
      assert.equal(options.body.get("code"), "fixture-code");
      return Response.json({ access_token: "fixture-access" });
    }
    assert.equal(url, "https://api.github.com/user");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer fixture-access");
    return Response.json({ id: 123, login: "alice", email: "private@example.test" });
  });
  assert.deepEqual(await provider.identify("fixture-code", verifier), { id: 123, login: "alice" });
});
