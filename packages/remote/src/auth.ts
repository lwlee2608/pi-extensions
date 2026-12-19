import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Account, IdentityProvider } from "./github.ts";

export const secret = () => randomBytes(32).toString("base64url");
export const challenge = (value: string) => createHash("sha256").update(value).digest("base64url");

// Entries expire on read as well as during cleanup. Never evict an active login to admit a new one.
function store<T>(seconds: number, limit: number, removed?: (key: string, value: T) => void) {
  const entries = new Map<string, { value: T; until: number }>();
  return {
    put(key: string, value: T, replace?: string) {
      if (entries.size >= limit && (replace === undefined || !entries.has(replace))) return false;
      if (replace !== undefined) this.remove(replace);
      entries.set(key, { value, until: Date.now() + seconds * 1000 });
      return true;
    },
    get(key: string) {
      const entry = entries.get(key);
      if (entry && entry.until > Date.now()) return entry.value;
    },
    remove(key: string) {
      const entry = entries.get(key);
      if (entry && entries.delete(key)) removed?.(key, entry.value);
    },
    sweep() {
      const now = Date.now();
      for (const [key, entry] of entries) if (entry.until <= now) this.remove(key);
    },
    count(matches: (value: T) => boolean) {
      let count = 0;
      for (const entry of entries.values()) if (matches(entry.value)) count++;
      return count;
    },
  };
}

export function authentication(provider: IdentityProvider, app: string, secure: boolean, disconnect?: (token: string, session: { account: Account }) => void) {
  const pending = store<{ binding: string; verifier: string; terminal: string | null; session: string; claimed: boolean }>(300, 2048);
  const tickets = store<{ account: Account; terminal: string }>(120, 2048);
  const sessions = store<{ account: Account; pair: string }>(86400, 10000, disconnect);
  // A successful response may still be in transit while its binding cookie is present.
  const issued = store<{ token: string; predecessor?: string }>(300, 10000);
  const prefix = secure ? "__Host-pi-" : "pi-";
  function cookie(req: IncomingMessage, name: string) {
    const start = `${prefix}${name}=`;
    return req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(start))?.slice(start.length) ?? "";
  }
  function bindings(req: IncomingMessage) {
    return req.headers.cookie?.split(/;\s*/).filter(c => c.startsWith(`${prefix}oauth-`)) ?? [];
  }
  // Concurrent first sign-ins can share a browser without sharing a session token.
  function cancelBrowserFlows(pairs: string[]) {
    for (const pair of pairs) {
      const [state, binding] = pair.slice(`${prefix}oauth-`.length).split("=");
      const flow = pending.get(state);
      if (flow && !flow.terminal && flow.binding === binding) pending.remove(state);
      const replacement = issued.get(pair);
      if (replacement) {
        sessions.remove(replacement.token);
        issued.remove(pair);
      }
    }
  }
  function activeSession(req: IncomingMessage) {
    const token = cookie(req, "session");
    return sessions.get(token) ? token : "";
  }
  function set(res: ServerResponse, name: string, value: string, age: number) {
    res.appendHeader("Set-Cookie", `${prefix}${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`);
  }
  return {
    sweep() { pending.sweep(); tickets.sweep(); sessions.sweep(); issued.sweep(); },
    login(url: URL, req: IncomingMessage, res: ServerResponse) {
      // Bound abandoned flows so their cookies cannot crowd out a session.
      const pairs = bindings(req);
      if (pairs.length >= 8) return res.writeHead(429).end("Too many sign-ins. Finish one or retry in five minutes.");
      const terminal = url.searchParams.get("terminal");
      if (terminal !== null && !/^[\w-]{43}$/.test(terminal)) return res.writeHead(400).end();
      const state = secret(), binding = secret(), verifier = secret();
      if (!pending.put(state, { binding, verifier, terminal, session: activeSession(req), claimed: false })) return res.writeHead(429).end();
      if (!terminal) cancelBrowserFlows(pairs);
      set(res, `oauth-${state}`, binding, 300);
      res.writeHead(302, { Location: provider.authorize(state, challenge(verifier)) }).end();
    },
    async callback(url: URL, req: IncomingMessage, res: ServerResponse, allowInvalid: () => boolean) {
      const state = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code");
      const flow = pending.get(state);
      if (!flow || flow.claimed || flow.binding !== cookie(req, `oauth-${state}`) || !code) {
        if (!allowInvalid()) return res.writeHead(429).end();
        return res.writeHead(400).end("Invalid or expired sign-in. Try again.");
      }
      // Each rate-limited login start pays for exactly one provider lookup.
      flow.claimed = true;
      set(res, `oauth-${state}`, "", 0);
      const previous = activeSession(req);
      let account: Account;
      try {
        account = await provider.identify(code, flow.verifier);
        if (res.destroyed) return;
        if (pending.get(state) !== flow || (!flow.terminal && (previous !== flow.session || previous !== activeSession(req)))) {
          return res.writeHead(409).end("Sign-in expired or superseded. Sign in again.");
        }
      } finally {
        pending.remove(state);
      }
      const token = secret();
      if (flow.terminal) {
        if (!tickets.put(token, { account, terminal: flow.terminal })) return res.writeHead(429).end();
        res.end(`Signed in as @${account.login}. Paste this code only in the terminal that started sign-in. Expires in two minutes.\n\n${token}\n`);
      } else {
        sessions.sweep();
        const prior = sessions.get(previous);
        const rotating = prior?.account.id === account.id;
        if (!rotating && sessions.count(session => session.account.id === account.id) >= 8) {
          return res.writeHead(429).end("Too many browser sessions. Sign out elsewhere or wait for a session to expire.");
        }
        const pair = `${prefix}oauth-${state}=${flow.binding}`;
        if (!sessions.put(token, { account, pair }, previous)) return res.writeHead(429).end();
        cancelBrowserFlows(bindings(req));
        // At most one short-lived binding per live session, including rotations.
        const predecessor = rotating ? previous : undefined;
        if (!issued.put(pair, { token, predecessor }, prior?.pair)) {
          sessions.remove(token);
          return res.writeHead(429).end();
        }
        set(res, "session", token, 86400);
        res.writeHead(303, { Location: app }).end();
      }
    },
    activeSession,
    browser(req: IncomingMessage) { return sessions.get(cookie(req, "session"))?.account; },
    // The old cookie can revoke its direct rotation, never authenticate a request.
    revokeRotation(req: IncomingMessage, displayedId: string) {
      const previous = cookie(req, "session");
      if (!previous) return false;
      for (const pair of bindings(req)) {
        const rotation = issued.get(pair);
        if (rotation?.predecessor !== previous) continue;
        const session = sessions.get(rotation.token);
        if (!session || String(session.account.id) !== displayedId) continue;
        sessions.remove(rotation.token);
        issued.remove(pair);
        return true;
      }
      return false;
    },
    logout(req: IncomingMessage, res: ServerResponse) {
      // Revoke the request token only. A late Set-Cookie could erase a newer login.
      cancelBrowserFlows(bindings(req));
      const token = cookie(req, "session");
      const session = sessions.get(token);
      if (session) issued.remove(session.pair);
      sessions.remove(token);
      res.writeHead(204).end();
    },
    redeem(header?: string) {
      const match = /^Bearer ([\w-]{43})\.([\w-]{43})$/.exec(header ?? "");
      if (!match) return;
      const ticket = tickets.get(match[1]);
      if (!ticket || challenge(match[2]) !== ticket.terminal) return;
      tickets.remove(match[1]);
      return ticket.account;
    },
  };
}
