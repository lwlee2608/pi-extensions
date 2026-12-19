import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { relay } from "../src/relay.ts";
import { web } from "../src/web.ts";

export function fixture(relayPort = 8787, appPort = 8788, providerPort = 8789) {
  if (process.env.NODE_ENV === "production") throw new Error("Local identity fixture forbidden in production");
  const local = "http://127.0.0.1:";
  const origin = local + relayPort, app = local + appPort, provider = local + providerPort;
  const choose = createServer((req, res) => {
    const state = new URL(provider + req.url).searchParams.get("state");
    if (req.headers.host !== `127.0.0.1:${providerPort}` || !state || !/^[\w-]{43}$/.test(state)) return res.writeHead(400).end();
    res.writeHead(200, { "Content-Type": "text/html", "Referrer-Policy": "no-referrer" });
    res.end(`<meta name="viewport" content="width=device-width"><h1>Local test accounts</h1>` + ["A", "B"].map(login =>
      `<p><a href="${origin}/callback?state=${state}&code=${login}">Sign in as ${login}</a></p>`).join(""));
  });
  const service = relay(origin, app, {
    authorize: state => `${provider}/?state=${state}`,
    async identify(login) {
      if (login !== "A" && login !== "B") throw new Error("Unknown fixture account");
      return { id: login === "A" ? 1 : 2, login };
    },
  });
  return { origin, app, servers: [service.listen(relayPort, "127.0.0.1"), web(app, origin).listen(appPort, "127.0.0.1"), choose.listen(providerPort, "127.0.0.1")] };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`Local Pi Remote: ${fixture().app}`);
