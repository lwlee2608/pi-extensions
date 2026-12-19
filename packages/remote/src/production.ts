import { getDomain } from "tldts";
import { github } from "./github.ts";
import { relay } from "./relay.ts";
import { web } from "./web.ts";

const env = process.env;
if (env.PI_REMOTE_FIXTURE !== undefined) throw new Error("Local identity fixture forbidden in production");
function https(origin = "") {
  if (!origin.startsWith("https://") || new URL(origin).origin !== origin) throw new Error("Expected HTTPS origin");
  return origin;
}
const origin = https(env.PI_REMOTE_RELAY);
const app = https(env.PI_REMOTE_APP);
function site(host: string) {
  return host.endsWith(".") ? null : getDomain(host, { allowPrivateDomains: true });
}
const relayHost = new URL(origin).hostname, appHost = new URL(app).hostname;
const domain = site(relayHost);
if (relayHost === appHost || !domain || domain !== site(appHost)) {
  throw new Error("Use separate same-site app and relay hosts for SameSite cookies");
}
const provider = github(env.GITHUB_CLIENT_ID ?? "", env.GITHUB_CLIENT_SECRET ?? "", `${origin}/callback`);
relay(origin, app, provider).listen(8787, "127.0.0.1");
web(app, origin).listen(8788, "127.0.0.1");
