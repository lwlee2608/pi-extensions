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
