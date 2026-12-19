import { readFileSync } from "node:fs";
import { createServer } from "node:http";

export function web(app: string, relay: string) {
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8").replaceAll("RELAY_ORIGIN", relay);
  const script = readFileSync(new URL("../web/app.js", import.meta.url));
  const host = new URL(app).host;
  return createServer((req, res) => {
    if (req.headers.host !== host || req.method !== "GET") return res.writeHead(400).end();
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src ${relay}; frame-ancestors 'none'; base-uri 'none'`);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    if (req.url === "/app.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(script);
    res.writeHead(404).end();
  });
}
