import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { callExa, timed, type Deps } from "./exa.ts";

export const pageSize = 20_000;
const maxBytes = 5 * 1024 * 1024;
const maxRedirects = 5;
const maxRawUrls = 256;
const rawMs = 10 * 60_000;
const textTypes = /^(text\/|application\/(json|xml|javascript|x-ndjson)|application\/[\w.+-]+\+(json|xml)|image\/svg\+xml)/i;

export type Lookup = (host: string) => Promise<string[]>;
export interface ReadDeps extends Deps { lookup?: Lookup; rawUrls?: Map<string, number> }
export interface ReadResult { text: string; source: "exa" | "direct"; more: boolean }

const resolve: Lookup = host => dnsLookup(host, { all: true }).then(list => list.map(entry => entry.address), () => []);

export async function read(url: string, offset: number, deps: ReadDeps): Promise<ReadResult> {
  let target: URL;
  try { target = new URL(url); } catch { throw new Error(`Invalid URL: ${url}`); }
  if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error(`Only http and https URLs are supported: ${url}`);
  if (target.username || target.password) throw credentialsError();
  target.hash = "";
  const lookup = deps.lookup ?? resolve;
  const directly = (publicOnly: Lookup | undefined) => direct(target, deps, publicOnly).catch((error: Error) => {
    throw new Error(`Could not read ${target.href}: ${error.message}`);
  });
  if (await isPrivate(target, lookup)) return page(await directly(undefined), offset, "direct");
  if (pinned(deps.rawUrls, target.href)) return page(await directly(lookup), offset, "direct");
  try {
    return page(await callExa("web_fetch_exa", { urls: [target.href], maxCharacters: offset + pageSize + 1 }, deps), offset, "exa");
  } catch (exaError) {
    if (deps.signal?.aborted) throw exaError;
    const reason = (exaError as Error).message.replace(/\s*\n\s*/g, " ");
    let raw: string;
    try { raw = await direct(target, deps, lookup); } catch (directError) {
      throw new Error(`Exa could not read ${target.href}: ${reason}\nDirect fetch also failed: ${(directError as Error).message}`);
    }
    remember(deps.rawUrls, target.href);
    const result = page(raw, 0, "direct");
    const restart = offset > 0 ? " Earlier parts came from Exa markdown, so this restarts from the top of the raw response." : "";
    return { ...result, text: `[Exa could not read this page (${reason}). Showing the raw response.${restart}]\n\n${result.text}` };
  }
}

function pinned(rawUrls: Map<string, number> | undefined, href: string): boolean {
  const since = rawUrls?.get(href);
  return since !== undefined && Date.now() - since < rawMs;
}

function remember(rawUrls: Map<string, number> | undefined, href: string): void {
  if (!rawUrls) return;
  rawUrls.delete(href);
  if (rawUrls.size >= maxRawUrls) rawUrls.delete(rawUrls.keys().next().value!);
  rawUrls.set(href, Date.now());
}

function credentialsError(): Error {
  return new Error("URLs with a user name or password are not supported. Remove them from the URL.");
}

export async function isPrivate(url: URL, lookup: Lookup): Promise<boolean> {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(host)) return privateAddress(host);
  if (!host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return true;
  const addresses = await lookup(host);
  return addresses.length === 0 || addresses.some(privateAddress);
}

export function privateAddress(ip: string): boolean {
  const v4 = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || v6.startsWith("::ffff:") || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

async function direct(url: URL, deps: ReadDeps, publicOnly: Lookup | undefined): Promise<string> {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const next = await timed(current.host, deps.signal, async signal => {
      const response = await deps.fetch(current.href, { redirect: "manual", signal, headers: { accept: "text/markdown, text/plain, text/html, application/json, */*;q=0.5" } });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) {
        await response.body?.cancel();
        return new URL(location, current);
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      if (type && !textTypes.test(type)) {
        await response.body?.cancel();
        throw new Error(`the page is ${type.split(";")[0]}, which web_fetch cannot read`);
      }
      return readCapped(response);
    });
    if (typeof next === "string") return next;
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error(`redirect to unsupported URL ${next.protocol}`);
    if (next.username || next.password) throw credentialsError();
    if (publicOnly && await isPrivate(next, publicOnly)) throw new Error(`the page redirects to a private address (${next.host})`);
    current = next;
  }
  throw new Error(`more than ${maxRedirects} redirects`);
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size >= maxBytes) await reader.cancel();
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, maxBytes));
}

function page(text: string, offset: number, source: ReadResult["source"]): ReadResult {
  if (offset > 0 && offset >= text.length) return { text: `No content at offset ${offset}; the page has ${text.length} characters.`, source, more: false };
  const slice = text.slice(offset, offset + pageSize);
  const end = offset + slice.length;
  const more = text.length > end;
  const note = more ? `\n\n[Showing characters ${offset}–${end}. Call web_fetch with offset=${end} for more.]` : "";
  return { text: slice + note, source, more };
}
