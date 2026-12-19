import { createServer, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { authentication, challenge, secret } from "./auth.ts";
import type { IdentityProvider } from "./github.ts";
import { maxHelperFrame } from "./protocol.ts";

function quota(limit: number) {
  const counters = new Map<string | number, number>();
  return {
    allow(key: string | number) {
      const count = counters.get(key) ?? 0;
      if (count >= limit || (!count && counters.size >= 16384)) return false;
      counters.set(key, count + 1);
      return true;
    },
    reset() { counters.clear(); },
  };
}

export function relay(origin: string, app: string, provider: IdentityProvider) {
  const secure = origin.startsWith("https:");
  const phones = new Map<string, { ws: WebSocket; host: WebSocket; token: string; valid: () => boolean }>();
  const auth = authentication(provider, app, secure, (token, { account }) => {
    // A grant outlives a transport, never the browser login that held it.
    for (const computer of online.get(account.id)?.values() ?? []) send(computer, { event: "logout", login: challenge(token) });
    for (const phone of phones.values()) if (phone.token === token) phone.ws.terminate();
  });
  const host = new URL(origin).host;
  const anonymous = quota(90), logins = quota(30), accounts = quota(240), upgrades = quota(240);
  const maxComputers = 8, maxViewers = 16;
  // Each viewer polls 15 times/minute. Leave room for foreground refreshes
  // without spending the upgrade budget for reconnects and terminal switches.
  const presence = quota(maxComputers * maxViewers * 20);
  const online = new Map<number, Map<string, WebSocket>>();
  // Each helper schedules up to 1,200 snapshots/minute. Reserve room for
  // handshakes and cap the account even when it cycles computer connections.
  const phoneTraffic = quota(1800), computerTraffic = quota(1800), accountTraffic = quota(maxComputers * 1800);
  const sockets = new WebSocketServer({ noServer: true, autoPong: false, maxPayload: 32768, maxFragments: 8 });

  function send(ws: WebSocket, message: unknown, phone?: WebSocket) {
    const frame = JSON.stringify(message);
    if (phone && Buffer.byteLength(frame) > maxHelperFrame) return phone.terminate();
    if (ws.bufferedAmount > 131072) return ws.terminate();
    if (ws.readyState === ws.OPEN) ws.send(frame);
  }

  // The HTTPS ingress must overwrite X-Real-IP. Never use a client-supplied forwarding chain.
  function allowed(req: IncomingMessage, budget = anonymous) {
    const ip = secure ? req.headers["x-real-ip"] : req.socket.remoteAddress;
    return typeof ip === "string" && isIP(ip) !== 0 && budget.allow(ip);
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!req.url?.startsWith("/") || req.headers.host !== host || req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) {
      return res.writeHead(400, { Connection: "close" }).end();
    }
    const url = new URL(origin + req.url);
    const browser = req.headers.origin === app;
    if (browser) {
      res.setHeader("Access-Control-Allow-Origin", app);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    const account = browser && auth.browser(req);
    if (req.method === "GET" && url.pathname === "/v1/me") {
      const admitted = account ? presence.allow(account.id) : allowed(req);
      if (!admitted) return res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ account: account || null }));
      if (!account) return res.writeHead(401).end();
      const computers = online.get(account.id);
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ account, computers: computers ? [...computers.keys()] : [] }));
    }
    if (browser && req.method === "POST" && url.pathname === "/v1/logout") {
      const ids = url.searchParams.getAll("account");
      if (account) {
        if (ids.length === 1 && ids[0] === String(account.id)) return auth.logout(req, res);
        return res.writeHead(accounts.allow(account.id) ? 409 : 429).end();
      }
      if (ids.length === 1 && auth.revokeRotation(req, ids[0])) return res.writeHead(204).end();
    }
    if (account && url.pathname.startsWith("/v1/")) {
      if (!accounts.allow(account.id)) return res.writeHead(429).end();
      const computers = online.get(account.id);
      const id = /^\/v1\/computers\/([\w-]+)$/.exec(url.pathname)?.[1];
      if (req.method === "GET" && id && computers?.has(id)) {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id }));
      }
      return res.writeHead(404).end();
    }
    if (req.method === "GET" && url.pathname === "/login") {
      if (!allowed(req, logins)) return res.writeHead(429).end();
      return auth.login(url, req, res);
    }
    if (req.method === "GET" && url.pathname === "/callback") {
      void auth.callback(url, req, res, () => allowed(req)).catch(() => res.writeHead(502).end("Sign-in failed. Try again."));
      return;
    }
    res.writeHead(allowed(req) ? 401 : 429).end();
  });
  server.maxConnections = 2048;
  server.maxRequestsPerSocket = 100;
  server.on("upgrade", (req, socket, head) => {
    const reject = (status: number) => {
      socket.on("error", () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    };
    const target = req.headers.origin === app && /^\/v1\/phones\/([\w-]{43})$/.exec(req.url ?? "")?.[1];
    const account = req.headers.host !== host ? undefined : target ? auth.browser(req)
      : !req.headers.origin && req.url === "/v1/computer" ? auth.redeem(req.headers.authorization) : undefined;
    if (!account) return reject(allowed(req) ? 401 : 429);
    if (!upgrades.allow(account.id) || sockets.clients.size >= 1024) return reject(429);
    const computers = online.get(account.id) ?? new Map<string, WebSocket>();
    const computer = target ? computers.get(target) : undefined;
    if (target && !computer) return reject(404);
    if (computer ? [...phones.values()].filter(p => p.host === computer).length >= maxViewers : computers.size >= maxComputers) return reject(429);
    sockets.handleUpgrade(req, socket, head, ws => {
      const id = secret();
      if (computer) {
        const token = auth.activeSession(req);
        const valid = () => !!token && auth.activeSession(req) === token;
        phones.set(id, { ws, host: computer, token, valid });
        send(computer, { id, event: "connect", login: challenge(token) });
        ws.once("close", () => {
          phones.delete(id);
          send(computer, { id, event: "close" });
        });
        ws.on("message", data => {
          if (!Buffer.isBuffer(data) || data.length > 2048 || !valid() || !phoneTraffic.allow(account.id)) return ws.terminate();
          send(computer, { id, event: "data", data: data.toString() }, ws);
        });
      } else {
        computers.set(id, ws);
        online.set(account.id, computers);
        ws.once("close", () => {
          computers.delete(id);
          if (!computers.size) online.delete(account.id);
          for (const p of phones.values()) if (p.host === ws) p.ws.terminate();
        });
        ws.on("message", data => {
          if (!computerTraffic.allow(id) || !accountTraffic.allow(account.id)) return ws.terminate();
          try {
            const { id: route, message } = JSON.parse(data.toString());
            const phone = phones.get(route);
            if (phone?.host !== ws) return;
            if (!phone.valid()) return phone.ws.terminate();
            if (message === null) return phone.ws.close(4003);
            send(phone.ws, message);
          } catch { ws.terminate(); }
        });
        send(ws, { account, id });
      }
      let waiting = false;
      const heartbeat = setInterval(() => {
        if (waiting) return ws.terminate();
        waiting = true;
        ws.ping();
      }, 15000);
      ws.once("close", () => clearInterval(heartbeat));
      ws.on("pong", data => {
        if (!waiting || data.length) ws.terminate();
        waiting = false;
      });
      ws.on("ping", () => ws.terminate());
      ws.on("error", () => ws.terminate());
    });
  });
  const cleanup = setInterval(() => {
    auth.sweep();
    for (const budget of [anonymous, logins, accounts, upgrades, presence, phoneTraffic, computerTraffic, accountTraffic]) budget.reset();
  }, 60000);
  server.once("close", () => clearInterval(cleanup));
  return server;
}
