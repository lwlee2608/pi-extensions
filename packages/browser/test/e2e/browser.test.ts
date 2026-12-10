import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { browserExtension } from "../../src/index.ts";
import { MIN_PROTOCOL, PROTOCOL } from "../../src/host.js";
import { installHost, ORIGIN } from "../../src/install.ts";
import { launchChrome, type Cdp } from "./chrome.ts";
import { copyExtension, released } from "./extension.ts";

const EXTENSION = `${ORIGIN}/`;
const fixtures = fileURLToPath(new URL("fixtures/", import.meta.url));
const intruder = fileURLToPath(new URL("intruder/", import.meta.url));
// macOS TMPDIR is too long for the session socket path limit.
const work = await mkdtemp("/tmp/pi-browser-e2e-");

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

const fixtureServer = createServer(async (req, res) => {
  if (req.url!.startsWith("/redirect?to=")) { res.writeHead(302, { location: decodeURIComponent(req.url!.slice(13)) }).end(); return; }
  if (req.url === "/stall") return;
  if (req.url === "/api/data") {
    const status = req.headers.authorization === "Bearer fixture-secret-token" ? 201 : 401;
    res.writeHead(status, { "set-cookie": "session=fixture-secret-cookie", "x-fixture": "fixture-secret-header" }).end("fixture-secret-body");
    return;
  }
  if (req.url === "/hang") { res.writeHead(200, { "content-type": "text/html" }).write("<title>Hanging</title><h1>Never finishes</h1>"); return; }
  const body = await readFile(join(fixtures, new URL(req.url!, "http://x").pathname)).catch(() => undefined);
  if (body) res.writeHead(200, { "content-type": "text/html" }).end(body);
  else res.writeHead(404).end();
});
const site = `http://127.0.0.1:${await listen(fixtureServer)}/`;

process.env.PI_CODING_AGENT_DIR = join(work, "agent");
const configPath = join(work, "agent", "pi-browser", "config.json");
const sessions = join(work, "agent", "pi-browser", "sessions");
const profile = join(work, "profile");
const options = { browserDirs: [profile], connectTimeout: 10_000, callTimeout: 10_000 };

const stopped: string[] = [];

type Reply = string | boolean | (() => Promise<string>);

function session(id = "e2e", name = id, overrides = {}) {
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const tools = new Map<string, any>();
  const asked: string[] = [];
  const confirmed: string[][] = [];
  const answers: Reply[] = [];
  const notes: string[] = [];
  let command: (args: string, ctx: ExtensionContext) => Promise<void>;
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, [...handlers.get(event) ?? [], handler]),
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    getActiveTools: () => [...tools.keys()],
    setActiveTools: () => {},
  } as unknown as ExtensionAPI;
  const select = async (title: string, options: string[]) => {
    const next = answers.shift();
    const answer = typeof next === "function" ? await next() : next;
    if (title.startsWith("Run this JavaScript")) {
      confirmed.push([title, ...options]);
      if (typeof answer !== "boolean") throw new Error(`Unexpected eval prompt: ${title}`);
      return answer ? options[0] : options[1];
    }
    asked.push(title.match(/use (\S+) in Chrome/)![1]);
    if (typeof answer !== "string") throw new Error(`Unexpected prompt: ${title}`);
    return answer;
  };
  const ctx = { hasUI: true, cwd: work, abort: () => { stopped.push(id); }, ui: { notify: (text: string) => notes.push(text), select }, sessionManager: { getSessionId: () => id, getSessionName: () => name } } as unknown as ExtensionContext;
  const emit = (event: string) => { for (const handler of handlers.get(event) ?? []) handler({}, ctx); };
  browserExtension({ ...options, ...overrides })(pi);
  emit("session_start");
  const call = async (params: object, ...replies: Reply[]): Promise<{ content: any[] }> => {
    answers.push(...replies);
    try {
      return await tools.get("browser").execute("call", params, undefined, () => {}, ctx);
    } finally {
      assert.deepEqual(answers.splice(0), [], "every queued answer was asked for");
    }
  };
  const browser = async (params: object, ...replies: Reply[]): Promise<string> => (await call(params, ...replies)).content[0].text;
  const status = async () => { await command("", ctx); return notes.splice(0).join("\n"); };
  return { asked, confirmed, emit, call, browser, status, rename: (next: string) => { name = next; } };
}

let { asked, confirmed, emit, call, browser } = session();
const host = new URL(site).hostname;
const at = (name: string, path = "other.html") => `http://${name}.test:${new URL(site).port}/${path}`;

const settings = { RECONNECT_MS: 100, RECONNECT_MAX_MS: 200, NAVIGATE_WAIT_MS: 300 };
const extensionDir = await copyExtension(join(work, "extension"), settings);
const chrome = await launchChrome([extensionDir, intruder], profile);
const { cdp } = chrome;
await cdp.send("Target.setDiscoverTargets", { discover: true });

test.after(async () => {
  emit("session_shutdown");
  second.emit("session_shutdown");
  await chrome.close();
  fixtureServer.closeAllConnections();
  fixtureServer.close();
  await rm(work, { recursive: true, force: true, maxRetries: 10 });
});

async function target(match: (info: any) => boolean, on = cdp): Promise<any> {
  const created = on.waitFor("Target.targetCreated", ({ targetInfo }) => match(targetInfo));
  return (await on.send("Target.getTargets")).targetInfos.find(match) ?? (await created).targetInfo;
}

const isWorker = (info: any) => info.type === "service_worker" && info.url.startsWith(EXTENSION);

async function inWorker(expression: string, on: Cdp = cdp): Promise<any> {
  const { targetId } = await target(isWorker, on);
  const { sessionId } = await on.send("Target.attachToTarget", { targetId, flatten: true });
  try {
    const { result, exceptionDetails } = await on.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  } finally {
    await on.send("Target.detachFromTarget", { sessionId });
  }
}

async function onPage<T>(url: string, run: (sessionId: string) => Promise<T>): Promise<T> {
  const { targetId } = await target(info => info.type === "page" && info.url === url);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  try {
    return await run(sessionId);
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId });
  }
}

async function inPage(url: string, expression: string): Promise<any> {
  return onPage(url, async sessionId => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value);
}

async function until(condition: () => Promise<boolean>, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function decode({ data, mimeType }: { data: string; mimeType: string }): Promise<number[]> {
  return inWorker(`fetch("data:${mimeType};base64,${data}").then(response => response.blob()).then(createImageBitmap).then(bitmap => {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    canvas.drawImage(bitmap, 0, 0);
    return [bitmap.width, bitmap.height, ...canvas.getImageData(bitmap.width / 2, bitmap.height / 2, 1, 1).data];
  })`);
}

function ref(page: string, element: string): number {
  const match = page.match(new RegExp(`\\[(\\d+)\\] ${element}`));
  assert.ok(match, `no ref for ${element} in:\n${page}`);
  return Number(match[1]);
}

async function stopWorker(): Promise<void> {
  const worker = await target(isWorker);
  const stopped = cdp.waitFor("Target.targetDestroyed", ({ targetId }) => targetId === worker.targetId);
  await cdp.send("Target.closeTarget", { targetId: worker.targetId });
  await stopped;
}

async function wakeWorker(): Promise<void> {
  await cdp.send("Target.createTarget", { url: "about:blank", background: true });
}

async function hostPids(): Promise<number[]> {
  const pids: number[] = [];
  for (const pid of (await readdir("/proc")).filter(name => /^\d+$/.test(name))) {
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    if (args.includes(sessions) && args.some(arg => arg.endsWith("/src/host.js"))) pids.push(Number(pid));
  }
  return pids;
}

async function tcpListeners(pid: number): Promise<number[]> {
  const sockets = new Set<string>();
  for (const fd of await readdir(`/proc/${pid}/fd`)) {
    const inode = (await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")).match(/^socket:\[(\d+)\]$/)?.[1];
    if (inode) sockets.add(inode);
  }
  const ports: number[] = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of (await readFile(table, "utf8")).trim().split("\n").slice(1)) {
      const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
      if (state === "0A" && sockets.has(inode)) ports.push(parseInt(local.split(":").at(-1)!, 16));
    }
  }
  return ports;
}

test("a navigate to a new host asks first, and a denied one fails before Chrome loads it", async () => {
  await assert.rejects(browser({ action: "navigate", url: `${site}index.html` }, "Deny"), new RegExp(`did not allow the browser on ${host.replaceAll(".", "\\.")}`));
  assert.deepEqual(asked.splice(0), [host]);
  const { targetInfos } = await cdp.send("Target.getTargets");
  assert.ok(targetInfos.every((info: any) => !info.url.startsWith(site)));
});

test("navigate reaches Chrome through the extension and opens the page in a pi tab group", async () => {
  assert.match(await browser({ action: "navigate", url: `${site}index.html` }, "Allow for this session"), /^Tab \d+: Pi fixture </);
  assert.deepEqual(asked.splice(0), [host]);
  const group = await inWorker(`chrome.tabs.query({ url: "${site}index.html" }).then(([tab]) => chrome.tabGroups.get(tab.groupId)).then(group => group.title)`);
  assert.equal(group, "pi · e2e");
});

test("read returns the page text and refs, including shadow DOM and same-origin frames", async () => {
  const text = await browser({ action: "read" });
  assert.match(text, /heading "Pi fixture heading"/);
  assert.match(text, /Some page text\./);
  assert.match(text, /^\s*\[\d+\] button "Press me"$/m);
  assert.match(text, /^\s*\[\d+\] button "Shadow button"$/m);
  assert.match(text, /^\s*\[\d+\] link "Link inside frame"$/m);
  assert.deepEqual(asked, [], "a session-approved host does not ask again");
});

test("a redirect to a new host asks again, and allow once covers only that action", async () => {
  await assert.rejects(browser({ action: "navigate", url: `${site}redirect?to=${encodeURIComponent(at("redirect"))}` }, "Deny"), /did not allow the browser on redirect\.test/);
  await assert.rejects(browser({ action: "read" }, "Deny"), /redirect\.test/);
  assert.match(await browser({ action: "read" }, "Allow once"), /Not a pi tab/);
  await assert.rejects(browser({ action: "read" }, "Deny"), /redirect\.test/);
  const tabs = await browser({ action: "tabs" });
  assert.match(tabs, /^Tab \d+: \(unapproved host redirect\.test\) \(current\)$/m);
  assert.doesNotMatch(tabs, /Other tab|other\.html/);
  assert.deepEqual(asked.splice(0), ["redirect.test", "redirect.test", "redirect.test", "redirect.test"]);
  assert.match(await browser({ action: "navigate", url: `${site}index.html` }), /Pi fixture/);
  assert.deepEqual(asked, []);
});

test("no TCP port is open while the agent reads a page over the native host and a user-only socket", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const reading = browser({ action: "read" });
  const hosts = await hostPids();
  assert.equal(hosts.length, 1, "Chrome runs the native host for the e2e sessions folder");
  assert.deepEqual(await tcpListeners(hosts[0]), [], "the native host listens on no TCP port");
  assert.deepEqual(await tcpListeners(process.pid), [Number(new URL(site).port)], "pi listens on no TCP port; only the fixture server does");
  assert.equal((await stat(join(sessions, "e2e.sock"))).mode & 0o777, 0o600);
  assert.match(await reading, /heading "Pi fixture heading"/);
});

test("read refuses a tab outside the pi group", async () => {
  const tabId = await inWorker(`chrome.tabs.create({ url: "${site}other.html", active: false }).then(tab => tab.id)`);
  await assert.rejects(browser({ action: "read", tabId }), new RegExp(`Tab ${tabId} is not in your group`));
});

test("tabs lists the pi tab and only counts the others", async () => {
  const total = await inWorker("chrome.tabs.query({}).then(tabs => tabs.length)");
  const text = await browser({ action: "tabs" });
  assert.match(text, /Pi fixture .*index\.html.*\(current\)/);
  assert.doesNotMatch(text, /other\.html|Other tab|about:blank/);
  assert.match(text, new RegExp(`^${total - 1} other tabs are not in your group\\.$`, "m"));
});

test("navigate refuses non-http schemes", async () => {
  for (const url of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts"]) {
    await assert.rejects(browser({ action: "navigate", url }), /only opens http and https/);
    const answer = await inWorker(`handlers.navigate({ url: ${JSON.stringify(url)} }).then(() => "opened", error => error.message)`);
    assert.match(answer, /only opens http and https/);
  }
});

test("navigate in a new tab that times out before the page commits reports the pending page", async () => {
  assert.match(await browser({ action: "navigate", url: `${site}stall`, newTab: true }), /\(still loading\)$/);
});

test("navigate returns a page that never finishes loading as still loading, and it reads", async () => {
  const text = await browser({ action: "navigate", url: `${site}hang`, newTab: true });
  assert.match(text, /^Tab (\d+): Hanging <.*\/hang> \(still loading\)$/);
  assert.match(await browser({ action: "read" }), /heading "Never finishes"/);
});

const form = `${site}form.html`;

test("type, keys, and click fill and submit a form with real input events", async () => {
  assert.match(await browser({ action: "navigate", url: form, newTab: true }), /Pi form/);
  const page = await browser({ action: "read" });
  assert.match(await browser({ action: "type", ref: ref(page, 'textbox "Name"'), text: "hello pi" }), /^Typed 8 characters into \[\d+\] in tab \d+\.$/);
  assert.match(await browser({ action: "keys", keys: "Enter" }), /^Pressed Enter in tab \d+\.$/);
  assert.match(await browser({ action: "click", ref: ref(page, 'button "Clicked 0 times"') }), /^Clicked \[\d+\] in tab \d+\.$/);
  const after = await browser({ action: "read" });
  assert.match(after, /submitted: hello pi/);
  assert.match(after, /button "Clicked 1 times"/, "the click arrived as a trusted event");
  await browser({ action: "keys", ref: ref(page, 'textbox "Name"'), keys: `${process.platform === "darwin" ? "Meta" : "Control"}+a Backspace` });
  await browser({ action: "type", ref: ref(page, 'textbox "Name"'), text: "second" });
  await browser({ action: "keys", keys: "Enter" });
  assert.match(await browser({ action: "read" }), /submitted: second/, "select-all and Backspace cleared the field");
});

const intruded = (url: string) => until(() => inPage(url, "'intruded' in document.documentElement.dataset"));

test("a page holding another extension's frame, like a password manager's, is still read, typed into, and submitted", async () => {
  assert.match(await browser({ action: "navigate", url: `${form}?intrude`, newTab: true }), /Pi form/);
  await intruded(`${form}?intrude`);
  const page = await browser({ action: "read" });
  await browser({ action: "type", ref: ref(page, 'textbox "Name"'), text: "past the intruder" });
  await browser({ action: "keys", keys: "Enter" });
  assert.match(await browser({ action: "read" }), /submitted: past the intruder/);
});

test("a page holding another extension's frame that cannot be removed fails with the cause and the workaround", async () => {
  await browser({ action: "navigate", url: `${form}?intrude=object`, newTab: true });
  await intruded(`${form}?intrude=object`);
  await assert.rejects(browser({ action: "read" }), { message: /^Another extension, likely a password manager such as LastPass, has a frame in tab \d+ that Pi Browser could not remove, and Chrome does not let Pi Browser control a tab that holds another extension's frame\. Ask the user to turn that extension off for this site/ });
});

test("the pi overlay marks where the agent clicks, stays out of read and the page's reach, and its Stop button aborts the agent", async () => {
  const tabId = await inWorker(`chrome.tabs.query({ url: "${form}" }).then(([tab]) => chrome.tabs.update(tab.id, { active: true })).then(tab => tab.id)`);
  const page = await browser({ action: "read", tabId });
  assert.doesNotMatch(page, /Stop pi/);
  await browser({ action: "click", ref: ref(page, 'button "Clicked \\d+ times"') });
  const overlay = "!!document.querySelector('pi-overlay')";
  assert.deepEqual(await inPage(form, `[${overlay}, document.querySelector('pi-overlay').shadowRoot, typeof piStop]`), [true, null, "undefined"]);
  const [x, y] = await inPage(form, "(box => [box.x + box.width / 2, box.y + box.height / 2])(count.getBoundingClientRect())");
  const shot = await onPage(form, sessionId => cdp.send("Page.captureScreenshot", { format: "png", clip: { x: x - 1, y: y - 1, width: 2, height: 2, scale: 1 } }, sessionId));
  const [, , r, g, b] = await decode({ data: shot.data, mimeType: "image/png" });
  assert.ok(Math.abs(r - 0x3b) < 16 && Math.abs(g - 0x82) < 16 && Math.abs(b - 0xf6) < 16, `pixel ${r},${g},${b} at the clicked button is the pi cursor`);

  emit("agent_end");
  await until(async () => !(await inPage(form, overlay)));

  await browser({ action: "read", tabId });
  assert.equal(await inPage(form, overlay), true);
  const [stopX, stopY] = await inPage(form, "[innerWidth / 2, innerHeight - 34]");
  await onPage(form, async sessionId => {
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x: stopX, y: stopY, button: "left", clickCount: 1 }, sessionId);
  });
  await until(async () => stopped.length === 1);
  assert.deepEqual(stopped, ["e2e"]);
  await until(async () => !(await inPage(form, overlay)));
});

test("zero and empty params a model fills in count as not given", async () => {
  const blank = { tabId: 0, ref: 0, url: "", text: "", code: "", keys: "", newTab: false };
  const [, tabId] = (await browser({ ...blank, action: "tabs" })).match(/^Tab (\d+): .*\(current\)$/m)!;
  assert.match(await browser({ ...blank, action: "navigate", url: form }), new RegExp(`^Tab ${tabId}: Pi form`));
  const page = await browser({ ...blank, action: "read" });
  await browser({ ...blank, action: "type", ref: ref(page, 'textbox "Name"'), text: "zero" });
  assert.match(await browser({ ...blank, action: "keys", keys: "Enter" }), new RegExp(`^Pressed Enter in tab ${tabId}\\.$`));
  assert.match(await browser({ ...blank, action: "read" }), /submitted: zero/);
  await assert.rejects(browser({ ...blank, action: "click", ref: -1 }), /Ref \[-1\] is gone/);
});

test("a click that opens a dialog fails at once instead of hanging, and the tab works once it is answered", async () => {
  const page = await browser({ action: "read" });
  const start = Date.now();
  await assert.rejects(browser({ action: "click", ref: ref(page, 'button "Delete"') }), /opened a confirm dialog.*answer it in Chrome/);
  assert.ok(Date.now() - start < 2_000);
  await assert.rejects(browser({ action: "read" }), /opened a confirm dialog.*answer it in Chrome/);
  assert.ok(Date.now() - start < 2_000, "an open dialog refuses later actions at once");
  const tabId = await inWorker(`chrome.tabs.query({ url: "${form}" }).then(([tab]) => tab.id)`);
  await inWorker(`chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.handleJavaScriptDialog", { accept: false })`);
  assert.match(await browser({ action: "read" }), /declined/);
});

test("click reaches a ref inside a same-origin frame, and the frame navigating keeps the page's own refs", async () => {
  const page = await browser({ action: "read", tabId: await inWorker(`chrome.tabs.query({ url: "${site}index.html" }).then(([tab]) => tab.id)`) });
  await browser({ action: "click", ref: ref(page, 'link "Link inside frame"') });
  await until(async () => await inPage(`${site}index.html`, "document.querySelector('iframe').contentWindow.location.pathname") === "/index.html");
  await until(async () => (await browser({ action: "scroll", ref: ref(page, 'link "Link inside frame"') }).catch(error => error.message)).includes("is gone"));
  assert.match(await browser({ action: "click", ref: ref(page, 'button "Press me"') }), /^Clicked/);
});

test("click and keys bring a pi tab behind another tab to the front, since Chrome drops input in a hidden tab", async () => {
  const url = `${form}?behind`;
  await browser({ action: "navigate", url, newTab: true });
  const tabId = await inWorker(`chrome.tabs.query({ url: "${url}" }).then(([tab]) => tab.id)`);
  const active = () => inWorker(`chrome.tabs.get(${tabId}).then(tab => tab.active)`);
  // Headless Chrome drops input in a background tab only once its visual properties change, as a zoom does.
  const hide = async (zoom: number) => {
    await inWorker(`chrome.tabs.get(${tabId}).then(tab => chrome.tabs.create({ windowId: tab.windowId, url: "${site}other.html", active: true }))`);
    await inWorker(`chrome.tabs.setZoomSettings(${tabId}, { scope: "per-tab" }).then(() => chrome.tabs.setZoom(${tabId}, ${zoom}))`);
    assert.equal(await active(), false);
  };
  const page = await browser({ action: "read", tabId });
  await hide(1.25);
  await browser({ action: "click", tabId, ref: ref(page, 'button "Clicked 0 times"') });
  assert.match(await browser({ action: "read", tabId }), /button "Clicked 1 times"/);
  assert.equal(await active(), true);
  await hide(1);
  await browser({ action: "type", tabId, ref: ref(page, 'textbox "Name"'), text: "behind" });
  await browser({ action: "keys", tabId, keys: "Enter" });
  assert.match(await browser({ action: "read", tabId }), /submitted: behind/);
  assert.equal(await active(), true);
});

test("click refuses a ref whose center another element covers, naming it, and clicks a hidden checkbox through its label", async () => {
  const url = `${site}cover.html`;
  await browser({ action: "navigate", url, newTab: true });
  const page = await browser({ action: "read" });
  await assert.rejects(browser({ action: "click", ref: ref(page, 'button "Covered"') }), /Ref \[\d+\] is covered at its center by <div id="banner">, so a click there would miss it\./);
  assert.equal(await inPage(url, "clicks"), 0);
  assert.match(await browser({ action: "click", ref: ref(page, 'checkbox "Agree"') }), /^Clicked/);
  assert.equal(await inPage(url, "agree.checked"), true);
  for (const label of ["Slotted label", "Slotted text"]) await browser({ action: "click", ref: ref(page, `button "${label}"`) });
  assert.deepEqual(await inPage(url, "slotted"), ["Slotted label", "Slotted text"]);
});

test("scroll brings a ref below the fold into view", async () => {
  const url = `${form}?scroll`;
  await browser({ action: "navigate", url, newTab: true });
  const page = await browser({ action: "read" });
  const below = "document.getElementById('below').getBoundingClientRect().top";
  assert.ok(await inPage(url, below) > await inPage(url, "innerHeight"));
  assert.match(await browser({ action: "scroll", ref: ref(page, 'button "Below the fold"') }), /^Scrolled \[\d+\] into view in tab \d+\.$/);
  assert.ok(await inPage(url, below) < await inPage(url, "innerHeight"));
});

test("a ref goes stale when the page navigates", async () => {
  const page = await browser({ action: "read" });
  await browser({ action: "navigate", url: form });
  await assert.rejects(browser({ action: "click", ref: ref(page, 'button "Clicked 0 times"') }), /Ref \[\d+\] is gone .*Use read for fresh refs/);
});

test("screenshot brings a pi tab behind another tab to the front and returns a CSS-pixel JPEG of its page", async () => {
  const tabId = await inWorker(`chrome.tabs.query({ url: "${form}" }).then(tabs => tabs.at(-1).id)`);
  await inWorker(`chrome.tabs.get(${tabId}).then(tab => chrome.tabs.create({ windowId: tab.windowId, url: "${site}other.html", active: true }))`);
  const { content } = await call({ action: "screenshot", tabId });
  const [, shotWidth, shotHeight, file] = content[0].text.match(new RegExp(`^Screenshot of tab ${tabId}, (\\d+)x(\\d+) pixels\\. Saved to (.+\\.jpg)$`));
  assert.equal(content[1].mimeType, "image/jpeg");
  assert.equal((await readFile(file)).toString("base64"), content[1].data);
  assert.equal(await inWorker(`chrome.tabs.get(${tabId}).then(tab => tab.active)`), true);
  const [width, height, r, g, b] = await decode(content[1]);
  assert.deepEqual([width, height], [Number(shotWidth), Number(shotHeight)], "the result states the image's size");
  const [cssWidth, ratio] = await inPage(form, "[innerWidth, devicePixelRatio]");
  assert.equal(ratio, 2, "Chrome runs at 2x like a high-density screen");
  assert.ok(width > 500 && width <= cssWidth && height > 100, `${width}x${height} is captured at CSS size, not ${ratio}x`);
  assert.ok(Math.abs(r - 0x20) < 16 && Math.abs(g - 0x50) < 16 && Math.abs(b - 0xc0) < 16, `pixel ${r},${g},${b} is the fixture's background`);
  await browser({ action: "scroll", tabId, ref: ref(await browser({ action: "read", tabId }), 'button "Below the fold"') });
  const [, , red, green, blue] = await decode((await call({ action: "screenshot", tabId })).content[1]);
  assert.ok(Math.abs(red - 0xc0) < 16 && Math.abs(green - 0x20) < 16 && Math.abs(blue - 0x20) < 16, `pixel ${red},${green},${blue} is the scrolled-to footer`);
});

test("a pi tab on a non-web page, like about:blank, is refused and listed by its scheme only", async () => {
  const tabId = await inWorker(`openTab({ id: "e2e", name: "e2e" }).then(tab => tab.id)`);
  for (const params of [{ action: "read", tabId }, { action: "click", tabId, ref: 1 }, { action: "screenshot", tabId }]) {
    await assert.rejects(browser(params), /only acts on http and https pages.*about: page/);
  }
  assert.match(await browser({ action: "tabs" }), new RegExp(`^Tab ${tabId}: \\(about: page\\) \\(current\\)$`, "m"));
  assert.deepEqual(asked, []);
});

test("closing the bridge detaches the debugger from pi tabs", async () => {
  const page = await target(info => info.type === "page" && info.url === `${site}index.html`);
  assert.equal(page.attached, true);
  const detached = cdp.waitFor("Target.targetInfoChanged", ({ targetInfo }) => targetInfo.targetId === page.targetId && !targetInfo.attached);
  emit("session_shutdown");
  await detached;
});

test("the extension reconnects on its own when its stopped service worker wakes", async () => {
  await browser({ action: "tabs" });
  await stopWorker();
  const start = Date.now();
  await wakeWorker();
  assert.match(await browser({ action: "tabs" }), /Pi fixture/);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2_000, `reconnected after ${elapsed}ms`);
});

test("always saves the host, and a fresh session does not ask for it", async () => {
  assert.match(await browser({ action: "navigate", url: at("always"), newTab: true }, "Always allow"), /Other tab/);
  assert.deepEqual(asked.splice(0), ["always.test"]);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), { allowedHosts: ["always.test"] });
  emit("session_shutdown");
  ({ asked, confirmed, emit, call, browser } = session());
  assert.match(await browser({ action: "read" }), /Not a pi tab/);
  assert.match(await browser({ action: "navigate", url: at("always", "index.html") }), /Pi fixture/);
  assert.deepEqual(asked, []);
});

const second = session("e2e-b", "second");
const theirs = at("always", "form.html");

function groupOf(id: string): Promise<{ title: string; color: string }> {
  return inWorker(`chrome.storage.session.get("groups").then(({ groups }) => chrome.tabGroups.get(groups["${id}"])).then(({ title, color }) => ({ title, color }))`);
}

function tabGroup(url: string): Promise<{ id: number; title: string; color: string }> {
  return inWorker(`chrome.tabs.query({ url: "${url}" }).then(([tab]) => chrome.tabGroups.get(tab.groupId)).then(({ id, title, color }) => ({ id, title, color }))`);
}

function stopLabel(url: string): Promise<string> {
  return inWorker(`chrome.tabs.query({ url: "${url}" }).then(async ([{ id: tabId }]) => {
    const { frameTree } = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree");
    const { executionContextId: contextId } = await chrome.debugger.sendCommand({ tabId }, "Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: OVERLAY_WORLD });
    return (await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { contextId, expression: "piOverlay.stop.textContent", returnByValue: true })).result.value;
  })`);
}

test("two sessions navigate and read their own pages at the same time, each in its own labelled group", async () => {
  const [page, other] = await Promise.all([
    browser({ action: "navigate", url: at("always", "index.html") }).then(() => browser({ action: "read" })),
    second.browser({ action: "navigate", url: theirs }).then(() => second.browser({ action: "read" })),
  ]);
  assert.match(page, /heading "Pi fixture heading"/);
  assert.match(other, /textbox "Name"/);
  const [mine, yours] = [await groupOf("e2e"), await groupOf("e2e-b")];
  assert.equal(mine.title, "pi · e2e");
  assert.equal(yours.title, "pi · second");
  assert.notEqual(mine.color, yours.color);
});

test("each session's tabs lists only its own tabs", async () => {
  const other = await second.browser({ action: "tabs" });
  const [, tabId] = other.match(/^Tab (\d+): Pi form <.*> \(current\)$/m)!;
  assert.equal(other.match(/^Tab /gm)!.length, 1);
  const mine = await browser({ action: "tabs" });
  assert.match(mine, /Pi fixture/);
  assert.doesNotMatch(mine, new RegExp(`^Tab ${tabId}:|Pi form <http://always`, "m"));
});

test("a session acting on another session's tabId is refused, whatever the action", async () => {
  const mine = await inWorker(`chrome.tabs.query({ url: "${at("always", "index.html")}" }).then(([tab]) => tab.id)`);
  const yours = await inWorker(`chrome.tabs.query({ url: "${theirs}" }).then(([tab]) => tab.id)`);
  for (const params of [{ action: "read" }, { action: "click", ref: 1 }, { action: "screenshot" }, { action: "eval", code: "1" }, { action: "navigate", url: theirs }]) {
    await assert.rejects(second.browser({ ...params, tabId: mine }), new RegExp(`Tab ${mine} is not in your group`));
    await assert.rejects(browser({ ...params, tabId: yours }), new RegExp(`Tab ${yours} is not in your group`));
  }
  assert.match(await second.browser({ action: "read" }), /textbox "Name"/);
});

test("screenshots from two sessions at once each capture their own tab", async () => {
  const [mine, yours] = await Promise.all([call({ action: "screenshot" }), second.call({ action: "screenshot" })]);
  const blue = ([, , r, g, b]: number[]) => Math.abs(r - 0x20) < 16 && Math.abs(g - 0x50) < 16 && Math.abs(b - 0xc0) < 16;
  assert.ok(blue(await decode(yours.content[1])), "the second session's shot is its form");
  assert.ok(!blue(await decode(mine.content[1])), "the first session's shot is its own page, not the form");
});

test("a renamed session's group title follows on its next action", async () => {
  second.rename("renamed");
  await second.browser({ action: "tabs" });
  assert.equal((await groupOf("e2e-b")).title, "pi · renamed");
});

test("the overlay's Stop button names its session and stops only the session that owns the tab", async () => {
  await inWorker(`chrome.tabs.query({ url: "${theirs}" }).then(([tab]) => chrome.tabs.update(tab.id, { active: true }))`);
  await second.browser({ action: "read" });
  assert.equal(await stopLabel(theirs), "Stop pi · renamed");
  const [x, y] = await inPage(theirs, "[innerWidth / 2, innerHeight - 34]");
  await onPage(theirs, async sessionId => {
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
  });
  await until(async () => stopped.length === 2);
  await browser({ action: "tabs" });
  assert.deepEqual(stopped, ["e2e", "e2e-b"]);
  second.emit("session_shutdown");
});

test("an exited session's group is retitled ended, keeps its tabs, and is untracked", async () => {
  await until(async () => (await tabGroup(theirs)).title === "pi · renamed (ended)");
  assert.equal(await inWorker(`chrome.storage.session.get("groups").then(({ groups }) => "e2e-b" in groups)`), false);
  const tabId = await inWorker(`chrome.tabs.query({ url: "${theirs}" }).then(([tab]) => tab.id)`);
  await until(async () => !(await inWorker(`attached.has(${tabId})`)));
  const attached = await inWorker(`attach(${tabId}).then(() => "attached", error => error.message)`);
  assert.match(attached, /not in a live pi group/, "a call still in flight for the ended session cannot reattach the debugger");
});

test("a session reconnecting with the same id acts in its old group, under its title and a color no live group uses", async () => {
  const ended = await tabGroup(theirs);
  const third = session("e2e-c", "third");
  await third.browser({ action: "navigate", url: at("always", "other.html") });
  const taken = await groupOf("e2e-c");
  assert.equal(taken.color, ended.color, "the ended group's color was free for a new session");
  const resumed = session("e2e-b", "renamed");
  assert.match(await resumed.browser({ action: "read" }), /textbox "Name"/);
  const group = await tabGroup(theirs);
  assert.equal(group.id, ended.id);
  assert.equal(group.title, "pi · renamed");
  assert.ok(![taken.color, (await groupOf("e2e")).color].includes(group.color), `${group.color} is not used by another live group`);
  const status = await resumed.status();
  assert.match(status, new RegExp(`^Your group: pi · renamed \\(${group.color}\\)$`, "m"));
  assert.match(status, /^Connected browser: Chromium \d+$/m);
  assert.doesNotMatch(status, /old unpacked/);
  resumed.emit("session_shutdown");
  third.emit("session_shutdown");
});

test("console returns the page's logged error and uncaught exception, and a navigation clears them", async () => {
  await browser({ action: "navigate", url: at("always", "debug.html") });
  const text = await browser({ action: "console" });
  assert.match(text, /^\[error\] fixture error: widget failed$/m);
  assert.match(text, /^\[exception\] Error: fixture uncaught/m);
  await browser({ action: "navigate", url: at("always", "index.html") });
  assert.match(await browser({ action: "console" }), /^No console messages in tab \d+ since its page loaded\.$/);
});

test("network lists the page's fetch with its status, and never its headers or body", async () => {
  await browser({ action: "navigate", url: at("always", "debug.html") });
  let text = "";
  await until(async () => /^GET 201 /m.test(text = await browser({ action: "network" })));
  assert.match(text, /^GET 200 Document http:\/\/always\.test:\d+\/debug\.html$/m);
  assert.match(text, /^GET 201 Fetch http:\/\/always\.test:\d+\/api\/data$/m, "the fetch carried its Authorization header");
  assert.doesNotMatch(text, /fixture-secret|Bearer|authorization|cookie/i);
});

test("network on a page loaded before the debugger reattached says it may be missing requests", async () => {
  const tabId = await inWorker(`chrome.tabs.query({ url: "${at("always", "debug.html")}" }).then(([tab]) => tab.id)`);
  const page = await target(info => info.type === "page" && info.url === at("always", "debug.html"));
  const detached = cdp.waitFor("Target.targetInfoChanged", ({ targetInfo }) => targetInfo.targetId === page.targetId && !targetInfo.attached);
  emit("session_shutdown");
  await detached;
  ({ asked, confirmed, emit, call, browser } = session());
  assert.match(await browser({ action: "network", tabId }), /^No requests in tab \d+ since the debugger attached; reload the page to see all requests\.$/);
  await browser({ action: "navigate", url: at("always", "debug.html"), tabId });
  assert.match(await browser({ action: "network", tabId }), /^\d+ requests in tab \d+ since its page loaded, oldest first:/);
});

test("a tab that changed group while the debugger attached starts fresh on its next action", async () => {
  const tabId = await inWorker(`chrome.tabs.query({ url: "${at("always", "debug.html")}" }).then(([tab]) => tab.id)`);
  assert.match(await browser({ action: "network", tabId }), /since its page loaded/);
  await inWorker(`attached.set(${tabId}, -2)`);
  assert.match(await browser({ action: "network", tabId }), /since the debugger attached/);
});

test("eval runs without asking on an approved host, and asks with its code shown once confirmEval is on", async () => {
  await browser({ action: "navigate", url: at("always", "debug.html"), newTab: true });
  assert.equal(await browser({ action: "eval", code: "document.title" }), "Pi debug");
  assert.deepEqual(JSON.parse(await browser({ action: "eval", code: "Promise.resolve({ title: document.title, n: 1 })" })), { title: "Pi debug", n: 1 });
  assert.match(await browser({ action: "eval", code: "missing.call()" }), /^Uncaught: ReferenceError: missing is not defined/);
  for (let i = 0; i < 2; i++) {
    assert.equal(await browser({ action: "eval", code: "const heading = await Promise.resolve(document.querySelector('h1'));\nheading.textContent" }), "Debug fixture");
  }
  const saved = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...saved, confirmEval: true }));
  try {
    assert.equal(await browser({ action: "eval", code: "document.title" }, true), "Pi debug");
    await assert.rejects(browser({ action: "eval", code: "document.title = 'changed'" }, false), /did not allow this eval/);
    assert.deepEqual(confirmed.splice(0), [
      ["Run this JavaScript in the always.test tab?\ndocument.title", "Run all 1 line", "Don't run"],
      ["Run this JavaScript in the always.test tab?\ndocument.title = 'changed'", "Run all 1 line", "Don't run"],
    ]);
  } finally {
    await writeFile(configPath, JSON.stringify(saved));
  }
  assert.deepEqual(asked, [], "eval adds its confirm, not a host prompt");
});

test("an eval that opens a dialog fails at once instead of hanging", async () => {
  await assert.rejects(browser({ action: "eval", code: "confirm('Sure?')" }), /opened a confirm dialog/);
  const tabId = await inWorker(`chrome.tabs.query({ url: "${at("always", "debug.html")}" }).then(tabs => tabs.at(-1).id)`);
  await inWorker(`chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.handleJavaScriptDialog", { accept: false })`);
  assert.equal(await browser({ action: "eval", code: "1 + 1" }), "2");
});

test("after a debugging cancel every call fails at once, across a worker restart, until it is allowed again", async () => {
  await inWorker(`chrome.storage.session.set({ canceled: true })`);
  for (const restart of [false, true]) {
    if (restart) await stopWorker();
    const start = Date.now();
    if (restart) await wakeWorker();
    await assert.rejects(browser({ action: "read" }), /canceled in Chrome.*toolbar icon/);
    assert.ok(Date.now() - start < 2_000);
  }
  await inWorker(`chrome.storage.session.remove("canceled")`);
  assert.match(await browser({ action: "read" }), /heading/);
});

test("a native host Chrome cannot start is explained in the toolbar title, and the extension recovers once it can", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  await browser({ action: "tabs" });
  const manifest = join(profile, "NativeMessagingHosts", "com.lwlee2608.pi_browser.json");
  await rename(manifest, `${manifest}.off`);
  for (const pid of await hostPids()) process.kill(pid);
  let title = "";
  await until(async () => /not found/.test(title = await inWorker("chrome.action.getTitle({})")));
  assert.match(title, /^Pi Browser: cannot start pi's native host \(Specified native messaging host not found\.\)\. .*click this icon to retry\. Snap and Flatpak/);
  await rename(`${manifest}.off`, manifest);
  assert.match(await browser({ action: "tabs" }), /^Tab \d+: /m);
  assert.equal(await inWorker("chrome.action.getTitle({})"), "Pi Browser: connected");
});

const title = () => inWorker("chrome.action.getTitle({})");

for (const [name, protocol, side, how] of [
  ["an extension older than pi needs", PROTOCOL + 1, "Pi Browser", "Pi Browser: restart Chrome, or click Update in chrome://extensions"],
  ["a pi older than the extension speaks", MIN_PROTOCOL - 1, "pi", "pi and restart it\\.$"],
] as const) {
  test(`${name} fails every call, /browser and the toolbar title with update ${side}`, async () => {
    const other = session(`e2e-protocol-${protocol}`, "other", { protocols: [protocol, protocol] });
    const message = new RegExp(`^Pi Browser protocol versions do not match \\(pi ${protocol}, extension ${MIN_PROTOCOL}-${PROTOCOL}, native host ${MIN_PROTOCOL}-${PROTOCOL}\\), so update ${how}`, "m");
    try {
      await assert.rejects(other.browser({ action: "tabs" }), { message });
      assert.match(await other.status(), message);
      assert.equal(await title(), `Pi Browser: a pi session and Pi Browser share no protocol version, so update ${side}.`);
    } finally {
      other.emit("session_shutdown");
    }
    await until(async () => !/update/.test(await title()));
  });
}

test("a 0.3.1 extension under the old ID still runs a read over protocol 2, /browser tells its user to switch to the store, and it is the side to update for a pi that needs more", async () => {
  const dir = join(work, "v0.3.1");
  const old = await released("browser-v0.3.1", join(dir, "package"));
  const legacy = await launchChrome([await copyExtension(join(dir, "extension"), settings, join(old, "chrome"))], join(dir, "profile"));
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const current = session("e2e-legacy", "legacy", { browserDirs: [join(dir, "profile")] });
  const ahead = session("e2e-legacy-ahead", "ahead", { browserDirs: [join(dir, "profile")], protocols: [PROTOCOL, PROTOCOL] });
  process.env.PI_CODING_AGENT_DIR = join(work, "agent");
  try {
    assert.match(await current.browser({ action: "navigate", url: `${site}index.html` }, "Allow for this session"), /Pi fixture/);
    assert.match(await current.browser({ action: "read" }), /heading "Pi fixture heading"/);
    assert.match(await current.status(), /^This is the old unpacked Pi Browser, .*Remove the unpacked copy in chrome:\/\/extensions, then install Pi Browser from the Chrome Web Store link above/m);
    await assert.rejects(ahead.browser({ action: "tabs" }), { message: new RegExp(`\\(pi ${PROTOCOL}, extension 2, native host 2\\), so update Pi Browser: `) });
  } finally {
    current.emit("session_shutdown");
    ahead.emit("session_shutdown");
    await legacy.close();
  }
});

test("a 0.3.1 pi still connects over protocol 2 to the new extension and host", async () => {
  await browser({ action: "tabs" });
  const old = await released("browser-v0.3.1", join(work, "v0.3.1-pi"));
  const { Bridge: OldBridge, listenSocket: oldListen } = await import(join(old, "src", "bridge.ts"));
  const bridge = new OldBridge({ transport: (handlers: unknown) => oldListen(join(sessions, "e2e-old-pi.sock"), handlers), connectTimeout: 10_000, callTimeout: 10_000 });
  try {
    assert.match((await bridge.call("status", {})).browser, /^Chromium \d+$/);
    assert.doesNotMatch(await title(), /update/);
  } finally {
    bridge.close();
  }
});

async function runningHost(name: string, extra: { RESTART_WAIT_MS?: number } = {}, range?: [number, number]) {
  const dir = join(work, name);
  const profile = join(dir, "profile");
  const agent = join(dir, "agent");
  const script = range ? join(dir, "host.mjs") : join(await released("browser-v0.3.1", join(dir, "package")), "src", "host.js");
  if (range) {
    const source = await readFile(new URL("../../src/host.js", import.meta.url), "utf8");
    await mkdir(dir, { recursive: true });
    await writeFile(script, source.replace(/^export const MIN_PROTOCOL = \d+;\nexport const PROTOCOL = \d+;$/m, `export const MIN_PROTOCOL = ${range[0]};\nexport const PROTOCOL = ${range[1]};`));
  }
  await installHost([profile], join(agent, "pi-browser", "sessions"), process.execPath, script);
  const chrome = await launchChrome([await copyExtension(join(dir, "extension"), { ...settings, ...extra })], profile);
  await chrome.cdp.send("Target.setDiscoverTargets", { discover: true });
  const worker = (expression: string) => inWorker(expression, chrome.cdp);
  await until(async () => await worker("typeof hostMax === \"undefined\" ? 0 : hostMax") === (range?.[1] ?? 2));
  await worker(`(() => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { read, restart } = handlers;
    Object.assign(handlers, { read: async (...args) => { await gate; return read(...args); }, restart: async (...args) => {
      globalThis.asked = true;
      await restart(...args);
      globalThis.handled = (globalThis.handled ?? 0) + 1;
      return {};
    } });
    Object.assign(globalThis, { release, before: host });
    const restartNow = restartHost;
    restartHost = () => { globalThis.gap = Date.now() - answered; restartNow(); };
  })()`);
  const open = (id: string, overrides = {}) => {
    process.env.PI_CODING_AGENT_DIR = agent;
    try {
      return session(id, id, { browserDirs: [profile], ...overrides });
    } finally {
      process.env.PI_CODING_AGENT_DIR = join(work, "agent");
    }
  };
  const group = (id: string) => worker(`chrome.storage.session.get("groups").then(({ groups }) => chrome.tabGroups.get(groups["${id}"])).then(({ id, title }) => ({ id, title }))`);
  return { chrome, worker, open, group, elsewhere: join(dir, "elsewhere") };
}

test("a native host older than pi needs restarts once another session's in-flight read finishes, and every session keeps its group", async () => {
  const { chrome, worker, open, group } = await runningHost("stale-host");
  const reader = open("reader");
  const keeper = open("keeper");
  const newer = open("newer", { protocols: [PROTOCOL, PROTOCOL] });
  try {
    await reader.browser({ action: "navigate", url: `${site}index.html` }, "Allow for this session");
    await keeper.browser({ action: "navigate", url: `${site}form.html` }, "Allow for this session");
    const before = [await group("reader"), await group("keeper")];
    const reading = reader.browser({ action: "read" });
    await until(() => worker("calls.size === 1"));
    const navigating = newer.browser({ action: "navigate", url: `${site}other.html` }, "Allow for this session");
    await until(() => worker("globalThis.asked === true"));
    assert.equal(await worker("host === before"), true, "the host keeps running while the read is in flight");
    await worker("release()");
    assert.match(await reading, /heading "Pi fixture heading"/);
    assert.match(await navigating, /Other tab/);
    assert.deepEqual(await worker("[host === before, hostMax]"), [false, PROTOCOL]);
    assert.ok(await worker("gap") >= 250, "the host restarts only once 250 ms pass with no call answered");
    assert.match(await reader.browser({ action: "read" }), /heading "Pi fixture heading"/);
    assert.match(await keeper.browser({ action: "tabs" }), /Pi form/);
    await until(async () => (await group("reader")).title === "pi · reader" && (await group("keeper")).title === "pi · keeper");
    assert.deepEqual([await group("reader"), await group("keeper")], before);
    assert.equal((await group("newer")).title, "pi · newer");
  } finally {
    reader.emit("session_shutdown");
    keeper.emit("session_shutdown");
    newer.emit("session_shutdown");
    await chrome.close();
  }
});

test("a native host restart is dropped when the pi that asked leaves, waits a bounded time for a call that never finishes, and a host still too old after it says to update pi", async () => {
  const { chrome, worker, open, elsewhere } = await runningHost("stuck-host", { RESTART_WAIT_MS: 300 });
  const reader = open("reader", { browserDirs: [elsewhere] });
  const quitter = open("quitter", { browserDirs: [elsewhere], protocols: [PROTOCOL, PROTOCOL] });
  const newer = open("newer", { browserDirs: [elsewhere], protocols: [PROTOCOL, PROTOCOL] });
  try {
    await reader.browser({ action: "navigate", url: `${site}index.html` }, "Allow for this session");
    const reading = assert.rejects(reader.browser({ action: "read" }), /Chrome extension disconnected/);
    await until(() => worker("calls.size === 1"));
    const quitting = assert.rejects(quitter.browser({ action: "tabs" }), /closed/);
    await until(() => worker("globalThis.asked === true"));
    quitter.emit("session_shutdown");
    await quitting;
    await until(() => worker("globalThis.handled === 1"));
    assert.equal(await worker("host === before"), true, "the host is not restarted for a pi that left");
    await assert.rejects(newer.browser({ action: "tabs" }), { message: new RegExp(`\\(pi ${PROTOCOL}, extension ${MIN_PROTOCOL}-${PROTOCOL}, native host 2; restarting the native host did not help\\), so update pi and restart it\\.$`) });
    await reading;
    assert.equal(await worker("host === before"), false);
    assert.equal(await worker("chrome.action.getTitle({})"), "Pi Browser: a pi session and Pi Browser share no protocol version, so update pi.");
  } finally {
    await worker("release()");
    reader.emit("session_shutdown");
    newer.emit("session_shutdown");
    await chrome.close();
  }
});

test("a native host newer than the extension fails calls and the toolbar title with update Pi Browser", async () => {
  const { chrome, worker, open, elsewhere } = await runningHost("newer-host", {}, [PROTOCOL + 1, PROTOCOL + 1]);
  const ahead = open("ahead", { browserDirs: [elsewhere], protocols: [MIN_PROTOCOL, PROTOCOL + 1] });
  try {
    await assert.rejects(ahead.browser({ action: "tabs" }), { message: new RegExp(`\\(pi ${MIN_PROTOCOL}-${PROTOCOL + 1}, extension ${MIN_PROTOCOL}-${PROTOCOL}, native host ${PROTOCOL + 1}\\), so update Pi Browser: `) });
    assert.equal(await worker("chrome.action.getTitle({})"), "Pi Browser: a pi session and Pi Browser share no protocol version, so update Pi Browser.");
  } finally {
    ahead.emit("session_shutdown");
    await chrome.close();
  }
});

const points = at("points", "points.html");
let image = { width: 0, height: 0 };

async function layout(): Promise<Record<string, [number, number]>> {
  const line = (await browser({ action: "read" })).match(/^\s*viewport .*$/m)![0];
  return Object.fromEntries([...line.matchAll(/(\w+) (\d+)[x,](\d+)/g)].map(([, name, x, y]) => [name, [Number(x), Number(y)]]));
}

async function pixel(name: string): Promise<[number, number]> {
  const { viewport: [width], [name]: [x, y] } = await layout();
  return [Math.round(x * image.width / width), Math.round(y * image.width / width)];
}

test("points: a point before any screenshot fails asking for one, and click needs a ref or a point", async () => {
  const [, tabId] = (await browser({ action: "navigate", url: points, newTab: true }, "Allow for this session")).match(/^Tab (\d+): Pi points/)!;
  assert.deepEqual(asked.splice(0), ["points.test"]);
  await inWorker(`chrome.tabs.update(${tabId}, { active: true }).then(tab => chrome.windows.update(tab.windowId, { width: 1800, height: 800 }))`);
  await until(async () => (await layout()).viewport[0] > 1568);
  await assert.rejects(browser({ action: "click", point: [10, 10] }), new RegExp(`^Error: Tab ${tabId} has no screenshot to take a point from\\. Use screenshot first`));
  await assert.rejects(browser({ action: "click" }), /click needs either a ref from read or a point from a screenshot/);
  assert.doesNotMatch(await browser({ action: "read" }), /mousedown/);
});

test("points: on a viewport wider than 1568 px, screenshot stays within the cap and a click at the target's pixel lands within 2 CSS px", async () => {
  const { viewport, target } = await layout();
  assert.ok(viewport[0] > 1568, `viewport ${viewport} is wider than the cap`);
  const { content } = await call({ action: "screenshot" });
  const [, width, height] = content[0].text.match(/, (\d+)x(\d+) pixels\./).map(Number);
  image = { width, height };
  assert.ok(width <= 1568 && width * height <= 1_150_000, `${width}x${height} is within the cap`);
  assert.deepEqual((await decode(content[1])).slice(0, 2), [width, height], "the stated size is the image's size");
  const [x, y] = await pixel("target");
  assert.match(await browser({ action: "click", point: [x, y] }), new RegExp(`^Clicked at \\(${x}, ${y}\\) on Canvas in tab \\d+\\.$`));
  const page = await browser({ action: "read" });
  assert.match(page, /mousedown left 1 at/);
  const [, clickX, clickY] = page.match(/click left 1 at (\d+),(\d+)/)!.map(Number);
  assert.ok(Math.abs(clickX - target[0]) <= 2 && Math.abs(clickY - target[1]) <= 2, `click at ${clickX},${clickY} is within 2 CSS px of ${target}`);
  await assert.rejects(browser({ action: "click", point: [width, 0] }), new RegExp(`Point \\(${width}, 0\\) is outside tab \\d+'s last screenshot, which is ${width}x${height} pixels\\.`));
});

test("points: right, double, and triple clicks reach the canvas with their button and count", async () => {
  await browser({ action: "navigate", url: points });
  const point = await pixel("target");
  assert.match(await browser({ action: "click", point, button: "right" }), /^Clicked at \(\d+, \d+\) on Canvas with the right button in tab \d+\.$/);
  assert.match(await browser({ action: "click", point, clickCount: 2 }), /^Double-clicked at/);
  assert.match(await browser({ action: "click", point, clickCount: 3 }), /^Triple-clicked at/);
  const page = await browser({ action: "read" });
  for (const event of ["mousedown right 1", "contextmenu right 0", "dblclick left 2", "click left 3"]) assert.match(page, new RegExp(`${event} at \\d+,\\d+`));
  assert.doesNotMatch(page, /click right/, "a right click fires no click event");
});

test("points: type with no ref and nothing focused fails, pointing to clicking a field first", async () => {
  await browser({ action: "navigate", url: points });
  await assert.rejects(browser({ action: "type", text: "lost" }), /^Error: Nothing has focus in tab \d+, so there is nowhere to type\. Click a field first/);
  assert.match(await browser({ action: "read" }), /textbox "Note"\n/);
});

test("points: clicking a text field by point, then type with no ref, puts the text in it", async () => {
  assert.match(await browser({ action: "click", point: await pixel("field") }), /on textbox "Note"/);
  assert.match(await browser({ action: "type", text: "by point" }), /^Typed 8 characters into textbox "Note" in tab \d+\.$/);
  assert.match(await browser({ action: "read" }), /textbox "Note" = "by point"/);
});

test("points: on a scrolled page, a click names the field under the point", async () => {
  await browser({ action: "navigate", url: points });
  await inPage(points, "scrollTo(0, 200)");
  await until(async () => (await layout()).scroll[1] === 200);
  assert.match(await browser({ action: "click", point: await pixel("field") }), /on textbox "Note"/);
});

test("points: a ref below the fold is hit-tested where it scrolled to, so its click is not refused as covered", async () => {
  await browser({ action: "navigate", url: at("points", "form.html?below") });
  assert.match(await browser({ action: "click", ref: ref(await browser({ action: "read" }), 'button "Below the fold"') }), /^Clicked \[\d+\]/);
  assert.match(await browser({ action: "read" }), /button "Clicked below"/);
});

test("points: a model that fills every field with placeholders can navigate, and scroll and click by ref with a placeholder point", async () => {
  const filled = { tabId: 0, newTab: false, ref: 0, point: [0, 0], to: [0, 0], delta: [0, 0], region: [0, 0, 1, 1], button: "left", clickCount: 1, text: "", code: "", keys: "" };
  const [, tabId] = (await browser({ ...filled, action: "navigate", url: at("points", "form.html?below") })).match(/^Tab (\d+): Pi form/)!;
  const below = ref(await browser({ action: "read" }), 'button "Below the fold"');
  assert.match(await browser({ ...filled, tabId: Number(tabId), action: "scroll", ref: below }), new RegExp(`^Scrolled \\[${below}\\] into view in tab ${tabId}\\.$`));
  assert.match(await browser({ ...filled, tabId: Number(tabId), action: "click", ref: below }), new RegExp(`^Clicked \\[${below}\\] in tab ${tabId}\\.$`));
  assert.match(await browser({ action: "read" }), /button "Clicked below"/);
});

const framed = at("frames", "points.html");

async function shoot(): Promise<void> {
  const [, width, height] = (await browser({ action: "screenshot" })).match(/, (\d+)x(\d+) pixels\./)!.map(Number);
  image = { width, height };
}

test("frames: a click inside the cross-site frame asks for the frame's host, not the tab's, and deny fails with the frame recording nothing", async () => {
  await browser({ action: "navigate", url: framed, newTab: true }, "Allow for this session");
  assert.deepEqual(asked.splice(0), ["frames.test"]);
  await shoot();
  await assert.rejects(browser({ action: "click", point: await pixel("frame") }, "Deny"), /^Error: The user did not allow the browser on frame\.test\.$/);
  assert.deepEqual(asked.splice(0), ["frame.test"]);
  assert.match(await browser({ action: "read" }), /frame got nothing/);
});

test("frames: a page that slides the cross-site frame under the pointer as it moves gets no press", async () => {
  await browser({ action: "navigate", url: `${framed}?slide` });
  await shoot();
  await assert.rejects(browser({ action: "click", point: await pixel("board") }), /^Error: During the click the page put content from frame\.test under point \(\d+, \d+\), so it stopped after 0 of 1 presses\./);
  assert.deepEqual(asked, []);
  const page = await browser({ action: "read" });
  assert.match(page, /frame got nothing/);
  assert.doesNotMatch(page, /mousedown/);
});

test("frames: allow once lets a triple click reach the frame's field asking once, and type with no ref and keys into it ask again, deny leaving it empty", async () => {
  await browser({ action: "navigate", url: framed });
  await shoot();
  assert.match(await browser({ action: "click", point: await pixel("framefield"), clickCount: 3 }, "Allow once"), /^Triple-clicked at \(\d+, \d+\) on textbox "Frame note" in a frame from frame\.test in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["frame.test"]);
  assert.match(await browser({ action: "read" }), /frame got click in frame\.test; clicks 3; field ""/);
  await assert.rejects(browser({ action: "type", text: "denied" }, "Deny"), /^Error: The user did not allow the browser on frame\.test\.$/);
  await assert.rejects(browser({ action: "keys", keys: "a" }, "Deny"), /^Error: The user did not allow the browser on frame\.test\.$/);
  assert.deepEqual(asked.splice(0), ["frame.test", "frame.test"]);
  assert.match(await browser({ action: "read" }), /frame got click in frame\.test; clicks 3; field ""/);
  assert.match(await browser({ action: "type", text: "typed" }, "Allow once"), /^Typed 5 characters into textbox "Frame note" in a frame from frame\.test in tab \d+\.$/);
  assert.match(await browser({ action: "keys", keys: "s" }, "Allow once"), /^Pressed s in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["frame.test", "frame.test"]);
  assert.match(await browser({ action: "read" }), /frame got input in frame\.test; clicks 3; field "typeds"/);
});

test("frames: after allow for this session on a click in the cross-site frame, more clicks, type with no ref, and keys there do not ask", async () => {
  await browser({ action: "navigate", url: framed });
  await shoot();
  const field = await pixel("framefield");
  await browser({ action: "click", point: field }, "Allow for this session");
  assert.deepEqual(asked.splice(0), ["frame.test"]);
  await browser({ action: "click", point: field });
  assert.match(await browser({ action: "type", text: "session" }), /^Typed 7 characters into textbox "Frame note" in a frame from frame\.test/);
  await browser({ action: "keys", keys: "Enter" });
  assert.deepEqual(asked, []);
  assert.match(await browser({ action: "read" }), /frame got keydown in frame\.test; clicks 2; field "session"/);
});

test("frames: on a scrolled page, a point in a frame nested in the scrolled cross-site frame asks for the innermost frame's host", async () => {
  await browser({ action: "navigate", url: framed });
  await inPage(framed, "scrollTo(0, 200)");
  await until(async () => (await layout()).scroll[1] === 200);
  await shoot();
  const nested = await pixel("nested");
  await assert.rejects(browser({ action: "click", point: nested }, "Deny"), /^Error: The user did not allow the browser on nested\.test\.$/);
  assert.deepEqual(asked.splice(0), ["nested.test"]);
  assert.match(await browser({ action: "read" }), /frame got nothing/);
  assert.match(await browser({ action: "click", point: nested }, "Allow once"), /on textbox "Frame note" in a frame from nested\.test in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["nested.test"]);
  assert.match(await browser({ action: "read" }), /frame got click in nested\.test; clicks 1; field ""/);
});

test("frames: a cross-site frame that navigated itself to about:blank is refused, not treated as the tab's site", async () => {
  await browser({ action: "navigate", url: `${framed}?frame=blank` });
  await shoot();
  await assert.rejects(browser({ action: "click", point: await pixel("frame") }), /^Error: Point \(\d+, \d+\) is in a frame showing an about: page, and Pi Browser acts only in http and https pages, so nothing was done\.$/);
  assert.deepEqual(asked, []);
});

test("frames: a page that navigates to another host while the user decides on its frame gets no input, and the new host is asked for", async () => {
  await browser({ action: "navigate", url: framed });
  await shoot();
  const away = at("away", "points.html");
  const leave = async () => {
    await inPage(framed, `location.href = ${JSON.stringify(away)}`);
    await until(async () => await inWorker(`chrome.tabs.query({ url: "${away}" }).then(([tab]) => tab?.status)`) === "complete");
    return "Allow once";
  };
  await assert.rejects(browser({ action: "click", point: await pixel("nested") }, leave, "Deny"), /^Error: The user did not allow the browser on away\.test\.$/);
  assert.deepEqual(asked.splice(0), ["nested.test", "away.test"]);
  assert.match(await browser({ action: "read" }, "Allow once"), /frame got nothing/);
  asked.splice(0);
});

test("frames: type with no ref and keys into a focused cross-site frame inside an open or closed shadow root ask for its host", async () => {
  for (const mode of ["open", "closed"]) {
    await browser({ action: "navigate", url: `${framed}?shadow=${mode}&host=shadow` });
    await shoot();
    assert.match(await browser({ action: "click", point: await pixel("framefield") }, "Allow once"), /on textbox "Frame note" in a frame from shadow\.test/);
    await assert.rejects(browser({ action: "type", text: "denied" }, "Deny"), /^Error: The user did not allow the browser on shadow\.test\.$/);
    await assert.rejects(browser({ action: "keys", keys: "a" }, "Deny"), /^Error: The user did not allow the browser on shadow\.test\.$/);
    assert.deepEqual(asked.splice(0), ["shadow.test", "shadow.test", "shadow.test"], `${mode} shadow root`);
    assert.match(await browser({ action: "read" }), /frame got click in shadow\.test; clicks 1; field ""/);
  }
});

test("frames: a click on a ref that is a cross-site frame, and type into a ref that forwards focus into one, ask for the frame's host", async () => {
  await browser({ action: "navigate", url: `${framed}?button=button&host=forward&forward` });
  const page = await browser({ action: "read" });
  await assert.rejects(browser({ action: "click", ref: ref(page, 'button "Embed button"') }, "Deny"), /^Error: The user did not allow the browser on button\.test\.$/);
  assert.match(await browser({ action: "read" }), /frame got nothing/);
  assert.match(await browser({ action: "click", ref: ref(page, 'button "Embed button"') }, "Allow once"), /^Clicked \[\d+\] in tab \d+\.$/);
  assert.match(await browser({ action: "read" }), /frame got click in button\.test; clicks 1/);
  await assert.rejects(browser({ action: "type", ref: ref(page, 'textbox "Note"'), text: "denied" }, "Deny"), /^Error: The user did not allow the browser on forward\.test\.$/);
  assert.match(await browser({ action: "type", ref: ref(page, 'textbox "Note"'), text: "hi" }, "Allow once"), /^Typed 2 characters into \[\d+\] in a frame from forward\.test in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["button.test", "button.test", "forward.test", "forward.test"]);
  assert.match(await browser({ action: "read" }), /frame got click in button\.test; clicks 1/);
});

test("frames: a click in the cross-site frame that opens a dialog fails at once instead of hanging", async () => {
  const url = `${framed}?host=dialog&frame=alert`;
  await browser({ action: "navigate", url });
  await shoot();
  const point = await pixel("frame");
  const start = Date.now();
  await assert.rejects(browser({ action: "click", point }, "Allow once"), /^Error: The page opened a alert dialog, which blocks the tab\./);
  assert.ok(Date.now() - start < 2_000, `failed after ${Date.now() - start}ms`);
  assert.deepEqual(asked.splice(0), ["dialog.test"]);
  const tabId = await inWorker(`chrome.tabs.query({ url: "${url}" }).then(([tab]) => tab.id)`);
  await inWorker(`chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.handleJavaScriptDialog", { accept: true })`);
  assert.match(await browser({ action: "read" }), /frame got click in dialog\.test; clicks 1/);
});

test("frames: keys that Tab into a session-approved cross-site frame keep pressing there without asking", async () => {
  await browser({ action: "navigate", url: framed });
  await shoot();
  await browser({ action: "click", point: await pixel("field") });
  assert.match(await browser({ action: "keys", keys: "Tab x" }), /^Pressed Tab x in tab \d+\.$/);
  assert.deepEqual(asked, []);
  assert.match(await browser({ action: "read" }), /frame got input in frame\.test; clicks 0; field "x"/);
});

test("frames: keys that Tab into an unapproved cross-site frame stop there, naming what was not pressed", async () => {
  await browser({ action: "navigate", url: `${framed}?host=tabbed` });
  await shoot();
  await browser({ action: "click", point: await pixel("field") });
  await assert.rejects(browser({ action: "keys", keys: "Tab x Enter" }), /^Error: Pressed Tab, then focus moved to content from tabbed\.test, so x Enter was not pressed\. Use keys again for the rest; the user is asked about tabbed\.test first\.$/);
  assert.deepEqual(asked, []);
  assert.match(await browser({ action: "read" }), /frame got nothing/);
});

const pointer = at("pointer", "pointer.html");
let pointerTab = 0;

const frontmost = () => inWorker(`chrome.tabs.get(${pointerTab}).then(tab => tab.active)`);

async function behind(url = pointer): Promise<void> {
  await inWorker(`chrome.tabs.get(${pointerTab}).then(tab => chrome.tabs.create({ windowId: tab.windowId, url: "${site}other.html", active: true }))`);
  // Headless Chrome drops input in a background tab only once its visual properties change, as a zoom does.
  await inWorker(`chrome.tabs.setZoomSettings(${pointerTab}, { scope: "per-tab" }).then(() => chrome.tabs.setZoom(${pointerTab}, 1.1)).then(() => chrome.tabs.setZoom(${pointerTab}, 1))`);
  await until(async () => await inPage(url, "document.visibilityState") === "hidden");
  assert.equal(await frontmost(), false);
}

function near([x, y]: number[], [wantX, wantY]: number[], what: string): void {
  assert.ok(Math.abs(x - wantX) <= 2 && Math.abs(y - wantY) <= 2, `${what} at ${x},${y} is within 2 CSS px of ${wantX},${wantY}`);
}

test("pointer: hover, drag, and scroll at a point refuse missing or empty points and deltas", async () => {
  const [, tabId] = (await browser({ action: "navigate", url: pointer, newTab: true }, "Allow for this session")).match(/^Tab (\d+): Pi pointer/)!;
  pointerTab = Number(tabId);
  assert.deepEqual(asked.splice(0), ["pointer.test"]);
  await inWorker(`chrome.tabs.update(${tabId}, { active: true }).then(tab => chrome.windows.update(tab.windowId, { width: 1800, height: 800 }))`);
  await until(async () => (await layout()).viewport[0] > 1568);
  await shoot();
  await assert.rejects(browser({ action: "hover" }), /^Error: hover needs a point from a screenshot\.$/);
  await assert.rejects(browser({ action: "drag", point: [10, 10] }), /^Error: drag needs a point from a screenshot where it starts and to, the point where it ends\.$/);
  await assert.rejects(browser({ action: "scroll", point: [10, 10] }), /^Error: scroll at a point needs delta: \[x, y\]/);
  await assert.rejects(browser({ action: "scroll", point: [10, 10], delta: [0, 0] }), /^Error: scroll at a point needs delta/);
  await assert.rejects(browser({ action: "drag", point: [10, 10], to: [image.width, 10] }), /^Error: Point \(\d+, 10\) is outside tab \d+'s last screenshot/);
  assert.match(await browser({ action: "read" }), /pad got nothing/);
});

test("pointer: hover on a pi tab behind another brings it to the front and opens the hover-only menu", async () => {
  assert.doesNotMatch(await browser({ action: "read" }), /Open item/);
  const point = await pixel("menu");
  await behind();
  assert.match(await browser({ action: "hover", point }), new RegExp(`^Hovered at \\(${point.join(", ")}\\) on navigation "Main" in tab ${pointerTab}\\.$`));
  assert.match(await browser({ action: "read" }), /link "Open item"/);
  assert.equal(await frontmost(), true);
});

test("pointer: drag on a pi tab behind another presses at the start, moves, and releases at the end, on a canvas and a slider", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const { padstart, padend } = await layout();
  const from = await pixel("padstart");
  const to = await pixel("padend");
  await behind();
  assert.match(await browser({ action: "drag", point: from, to }), new RegExp(`^Dragged from \\(${from.join(", ")}\\) on Canvas "Pad" to \\(${to.join(", ")}\\) on Canvas "Pad" in tab ${pointerTab}\\.$`));
  const [, downX, downY, moves, upX, upY] = (await browser({ action: "read" })).match(/pad got down at (\d+),(\d+); (\d+) moves; up at (\d+),(\d+)/)!.map(Number);
  near([downX, downY], padstart, "the press");
  assert.ok(moves >= 2, `${moves} moves between press and release`);
  near([upX, upY], padend, "the release");
  assert.equal(await frontmost(), true);

  assert.match(await browser({ action: "read" }), /slider "Volume" = "50"/);
  const thumb = await pixel("volume");
  const end = await pixel("volumeend");
  await behind();
  assert.match(await browser({ action: "drag", point: thumb, to: end }), /^Dragged from \(\d+, \d+\) on slider "Volume" to \(\d+, \d+\) on slider "Volume"/);
  const [, value] = (await browser({ action: "read" })).match(/slider "Volume" = "(\d+)"/)!;
  assert.ok(Number(value) >= 90, `the slider moved from 50 to ${value}`);
  assert.equal(await frontmost(), true);
});

test("pointer: scroll at a point on a pi tab behind another wheels the inner panel by the delta in screenshot pixels, not the page", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const { viewport: [width] } = await layout();
  const point = await pixel("panel");
  await behind();
  assert.match(await browser({ action: "scroll", point, delta: [0, 200] }), new RegExp(`^Scrolled by \\(0, 200\\) at \\(${point.join(", ")}\\) on region "Panel" in tab ${pointerTab}\\.$`));
  const want = Math.round(200 * width / image.width);
  assert.ok(want > 210, `the screenshot's scale makes ${want} CSS px differ from 200`);
  let scrolled = 0;
  await until(async () => (scrolled = Number((await browser({ action: "read" })).match(/panel at (\d+)/)![1])) >= want - 2);
  assert.ok(scrolled <= want + 2, `the panel scrolled ${scrolled} CSS px, not ${want}`);
  assert.deepEqual((await layout()).scroll, [0, 0], "the page did not scroll");
  assert.equal(await frontmost(), true);
});

test("pointer: drag on a pi tab behind another carries a native HTML5 drag and drop through to the drop", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const [card, bin] = [await pixel("card"), await pixel("bin")];
  await behind();
  assert.match(await browser({ action: "drag", point: card, to: bin }), /^Dragged from \(\d+, \d+\) on group to \(\d+, \d+\) on <div id="bin"> in tab \d+\.$/);
  const [, x, y] = (await browser({ action: "read" })).match(/^drag and drop got dragstart, dragenter, dragover, drop on bin at (\d+),(\d+), dragend$/m)!.map(Number);
  near([x, y], (await layout()).bin, "the drop");
  assert.equal(await frontmost(), true);
});

test("pointer: a page that slides the cross-site frame onto a native drag's end gets the drag cancelled, with no drop and nothing in the frame", async () => {
  const url = `${pointer}?dragslide&host=slid`;
  await browser({ action: "navigate", url });
  await shoot();
  await assert.rejects(browser({ action: "drag", point: await pixel("card"), to: await pixel("bin") }), /^Error: During the drag the page put content from slid\.test under (path|end) point \(\d+, \d+\), so it released the button back at the start point\./);
  assert.deepEqual(asked, []);
  const page = await browser({ action: "read" });
  assert.match(page, /^drag and drop got dragstart, dragenter, dragover, dragend$/m, "the drag reached the bin but did not drop there");
  assert.match(page, /frame got nothing/);
});

test("pointer: a drag, hover, or wheel over the cross-site frame asks for its host, deny acting on nothing, and a drag with both ends there asks once", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const [from, field, frame] = [await pixel("padstart"), await pixel("framefield"), await pixel("frame")];
  const denied = /^Error: The user did not allow the browser on dropzone\.test\.$/;
  await assert.rejects(browser({ action: "scroll", point: frame, delta: [0, 50] }, "Deny"), denied);
  await assert.rejects(browser({ action: "hover", point: frame }, "Deny"), denied);
  await assert.rejects(browser({ action: "drag", point: from, to: frame }, "Deny"), denied);
  await assert.rejects(browser({ action: "drag", point: frame, to: from }, "Deny"), denied);
  assert.deepEqual(asked.splice(0), ["dropzone.test", "dropzone.test", "dropzone.test", "dropzone.test"]);
  let page = await browser({ action: "read" });
  assert.match(page, /pad got nothing/);
  assert.match(page, /frame got nothing/);
  assert.match(await browser({ action: "drag", point: field, to: frame }, "Allow once"), /^Dragged from \(\d+, \d+\) on textbox "Frame note" in a frame from dropzone\.test to \(\d+, \d+\) on .* in a frame from dropzone\.test in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["dropzone.test"]);
  page = await browser({ action: "read" });
  assert.match(page, /frame got \w+ in dropzone\.test/);
  assert.match(page, /pad got nothing/);
});

test("pointer: a page that slides the cross-site frame onto a drag's path mid-drag gets no move and the release back at the start", async () => {
  const url = `${pointer}?slide&host=slid`;
  await browser({ action: "navigate", url });
  await shoot();
  const { padstart } = await layout();
  await assert.rejects(browser({ action: "drag", point: await pixel("padstart"), to: await pixel("padend") }), /^Error: During the drag the page put content from slid\.test under path point \(\d+, \d+\), so it released the button back at the start point\. Take a new screenshot and try again\.$/);
  assert.deepEqual(asked, []);
  const page = await browser({ action: "read" });
  const [, downX, downY, upX, upY] = page.match(/pad got down at (\d+),(\d+); \d+ moves; up at (\d+),(\d+)/)!.map(Number);
  near([downX, downY], padstart, "the press");
  near([upX, upY], padstart, "the release");
  assert.match(page, /frame got nothing$/m);
});

test("pointer: a drag whose path crosses the cross-site frame, ends outside it, asks for its host once; deny presses nothing, allow completes it", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const { pathstart, pathend } = await layout();
  const [from, to] = [await pixel("pathstart"), await pixel("pathend")];
  await assert.rejects(browser({ action: "drag", point: from, to }, "Deny"), /^Error: The user did not allow the browser on dropzone\.test\.$/);
  assert.deepEqual(asked.splice(0), ["dropzone.test"]);
  let page = await browser({ action: "read" });
  assert.match(page, /pad got nothing/);
  assert.match(page, /frame got nothing/);
  assert.match(await browser({ action: "drag", point: from, to }, "Allow once"), /^Dragged from \(\d+, \d+\) on Canvas "Pad" to \(\d+, \d+\) on .* in tab \d+\.$/);
  assert.deepEqual(asked.splice(0), ["dropzone.test"]);
  page = await browser({ action: "read" });
  const [, downX, downY, upX, upY] = page.match(/pad got down at (\d+),(\d+); \d+ moves; up at (\d+),(\d+)/)!.map(Number);
  near([downX, downY], pathstart, "the press");
  near([upX, upY], pathend, "the release");
});

test("pointer: a hover or click at a point under the overlay's Stop button reaches and names the page's element there", async () => {
  await browser({ action: "navigate", url: pointer });
  await shoot();
  const point = await pixel("stop");
  const stops = stopped.length;
  assert.match(await browser({ action: "hover", point }), /^Hovered at \(\d+, \d+\) on button "Under stop" in tab \d+\.$/);
  assert.match(await browser({ action: "read" }), /button "Under stop hovered"/);
  assert.match(await browser({ action: "click", point }), /^Clicked at \(\d+, \d+\) on button "Under stop hovered" in tab \d+\.$/);
  assert.match(await browser({ action: "read" }), /button "Under stop clicked"/);
  assert.equal(stopped.length, stops, "the Stop button was not pressed");
});

const zoomed = at("zoom", "points.html");

function targeted({ pixel: [r, g, b] }: { pixel: number[] }): void {
  assert.ok(Math.abs(r - 0xc0) < 16 && Math.abs(g - 0x20) < 16 && Math.abs(b - 0x20) < 16, `pixel ${r},${g},${b} at the zoom's center is the target`);
}

async function zoom(region: number[]): Promise<{ text: string; width: number; height: number; pixel: number[] }> {
  const { content } = await call({ action: "zoom", region });
  const [, width, height, file] = content[0].text.match(/, (\d+)x(\d+) pixels\. .* Saved to (.+\.jpg)$/);
  assert.equal((await readFile(file)).toString("base64"), content[1].data);
  const [decodedWidth, decodedHeight, ...pixel] = await decode(content[1]);
  assert.deepEqual([decodedWidth, decodedHeight], [Number(width), Number(height)], "the result states the image's size");
  return { text: content[0].text, width: Number(width), height: Number(height), pixel };
}

test("zoom: zoom before any screenshot fails asking for one, and a region upside down or outside the screenshot fails", async () => {
  const [, tabId] = (await browser({ action: "navigate", url: zoomed, newTab: true }, "Allow for this session")).match(/^Tab (\d+): Pi points/)!;
  assert.deepEqual(asked.splice(0), ["zoom.test"]);
  await inWorker(`chrome.tabs.update(${tabId}, { active: true }).then(tab => chrome.windows.update(tab.windowId, { width: 1800, height: 800 }))`);
  await until(async () => (await layout()).viewport[0] > 1568);
  await assert.rejects(browser({ action: "zoom", region: [0, 0, 100, 100] }), new RegExp(`^Error: Tab ${tabId} has no screenshot to zoom into\\. Use screenshot first, then give the region in its pixels\\.$`));
  await shoot();
  await assert.rejects(browser({ action: "zoom", region: [100, 100, 50, 150] }), /^Error: zoom needs region: \[x0, y0, x1, y1\], the top-left and bottom-right corners/);
  await assert.rejects(browser({ action: "zoom", region: [10, 10, 10.5, 20] }), /^Error: zoom needs region: \[x0, y0, x1, y1\], the top-left and bottom-right corners of a rectangle at least 1 pixel wide and tall/);
  await assert.rejects(browser({ action: "zoom", region: [0, 0, image.width + 1, 10] }), new RegExp(`^Error: Region \\(0, 0\\)-\\(${image.width + 1}, 10\\) is outside tab ${tabId}'s last screenshot, which is ${image.width}x${image.height} pixels\\.$`));
});

test("zoom: zoom on the small print returns that region at least twice as large as it is in the screenshot, within the size cap", async () => {
  await shoot();
  const region = [...await pixel("finestart"), ...await pixel("fineend")];
  const [x0, y0, x1, y1] = region;
  await inWorker(`globalThis.clips = []; globalThis.send = chrome.debugger.sendCommand; chrome.debugger.sendCommand = (target, method, params) => {
    if (method === "Page.captureScreenshot") clips.push(params.clip);
    return send.call(chrome.debugger, target, method, params);
  }`);
  let clips: { width: number; height: number }[] = [];
  const { text, width, height } = await zoom(region).finally(async () => { clips = await inWorker("chrome.debugger.sendCommand = send; clips"); });
  assert.equal(clips.length, 1);
  assert.ok(clips.every(clip => Number.isInteger(clip.width) && Number.isInteger(clip.height)), `clip ${JSON.stringify(clips)} has a whole CSS px size, which Chrome before 156 would otherwise truncate`);
  assert.match(text, new RegExp(`^Zoom of \\(${x0}, ${y0}\\)-\\(${x1}, ${y1}\\) in tab \\d+'s last screenshot, ${width}x${height} pixels\\. Points still refer to that screenshot, not this zoom\\.`));
  assert.ok(width >= 2 * (x1 - x0) && height >= 2 * (y1 - y0), `zoom ${width}x${height} is at least twice the region's ${x1 - x0}x${y1 - y0} in the screenshot`);
  assert.ok(width <= 1568 && height <= 1568 && width * height <= 1_150_000, `${width}x${height} is within the cap`);
});

test("zoom: a tall thin or wide flat region states the decoded image's size and keeps its long edge within the cap", async () => {
  for (const region of [[500, 50, 501, image.height - 50], [50, 300, image.width - 50, 301]]) {
    const { width, height } = await zoom(region);
    assert.ok(Math.max(width, height) <= 1568, `zoom of ${region} is ${width}x${height}, within the cap`);
  }
});

test("zoom: a click after a zoom, at a point from the full screenshot, still lands within 2 CSS px of the target", async () => {
  await browser({ action: "navigate", url: zoomed });
  await shoot();
  const { target } = await layout();
  const [x, y] = await pixel("target");
  targeted(await zoom([x - 20, y - 20, x + 20, y + 20]));
  assert.match(await browser({ action: "click", point: [x, y] }), new RegExp(`^Clicked at \\(${x}, ${y}\\) on Canvas in tab \\d+\\.$`));
  const [, clickX, clickY] = (await browser({ action: "read" })).match(/click left 1 at (\d+),(\d+)/)!.map(Number);
  near([clickX, clickY], target, "the click");
});

test("zoom: on a page scrolled both ways, a small zoom around the target is centered on it", async () => {
  const url = `${zoomed}?wide`;
  await browser({ action: "navigate", url });
  await inPage(url, "scrollTo(200, 100)");
  await until(async () => (await layout()).scroll.join() === "200,100");
  await shoot();
  const { viewport: [width], target: [targetX, targetY] } = await layout();
  const [x, y] = [targetX - 200, targetY - 100].map(css => Math.round(css * image.width / width));
  targeted(await zoom([x - 4, y - 4, x + 4, y + 4]));
});
