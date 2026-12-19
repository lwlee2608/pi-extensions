import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

export function web(app: string, relay: string) {
  const file = (name: string) => fileURLToPath(new URL(`../web/${name}`, import.meta.url));
  const phone = buildSync({ entryPoints: [file("phone.js")], bundle: true, write: false, minify: true }).outputFiles[0].contents;
  const files = new Map<string, [string, string | Uint8Array]>([
    ["/", ["text/html; charset=utf-8", readFileSync(file("index.html"), "utf8").replaceAll("RELAY_ORIGIN", relay)]],
    ["/app.js", ["text/javascript", readFileSync(file("app.js"))]],
    ["/phone.js", ["text/javascript", phone]],
    ["/manifest.webmanifest", ["application/manifest+json", readFileSync(file("manifest.webmanifest"))]],
    ["/icon-192.png", ["image/png", readFileSync(file("icon-192.png"))]],
    ["/icon-512.png", ["image/png", readFileSync(file("icon-512.png"))]],
  ]);
  const host = new URL(app).host;
  return createServer((req, res) => {
    if (req.headers.host !== host || req.method !== "GET") return res.writeHead(400).end();
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; manifest-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src ${relay} ${relay.replace(/^http/, "ws")}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    const asset = files.get(req.url ?? "");
    if (!asset) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
  });
}
