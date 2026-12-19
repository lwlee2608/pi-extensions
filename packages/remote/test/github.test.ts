import assert from "node:assert/strict";
import test from "node:test";
import { github } from "../src/github.ts";
import { challenge, secret } from "../src/auth.ts";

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
