import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Handlers } from "../src/bridge.ts";
import { MIN_PROTOCOL, PROTOCOL } from "../src/host.js";
import { browserExtension } from "../src/index.ts";
import { OLD_ORIGIN, ORIGIN } from "../src/install.ts";

function browser(reply?: { result: object } | { error: string }, platform: NodeJS.Platform = "linux", hello: { result: object } | { error: string } = { result: { version: PROTOCOL, host: PROTOCOL } }, origin?: string): () => Promise<string> {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  let command: (args: string, ctx: ExtensionContext) => Promise<void>;
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => void) => handlers.set(event, handler),
    registerTool: () => {},
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as unknown as ExtensionAPI;
  const transport = async (bridge: Handlers) => {
    if (reply) {
      const peer = { send: ({ id, method }: { id: number; method: string }) => queueMicrotask(() => bridge.message(peer, { id, ...method === "status" ? reply : method === "hello" ? hello : { error: method } })), close: () => {} };
      bridge.open(peer);
      if (origin) bridge.message(peer, { event: "origin", origin });
    }
    return () => {};
  };
  browserExtension({ transport, platform, connectTimeout: 10, callTimeout: 100 })(pi);
  const notes: string[] = [];
  const ctx = { hasUI: true, cwd: "/work/demo", ui: { notify: (text: string) => notes.push(text) }, sessionManager: { getSessionId: () => "id", getSessionName: () => "foo" } } as unknown as ExtensionContext;
  handlers.get("session_start")!({}, ctx);
  return async () => {
    await command("", ctx);
    handlers.get("session_shutdown")!({}, ctx);
    return notes.join("\n");
  };
}

test("/browser prints your group with its color and the connected browser", async () => {
  const text = await browser({ result: { browser: "Brave 141", group: { title: "pi · foo", color: "red" } } })();
  assert.match(text, /^Pi Browser in the Chrome Web Store: https:\/\/chromewebstore\.google\.com\/detail\/kpinkkhkgipfnicemfdgkdhbhacanbfi$/m);
  assert.match(text, /^Connected browser: Brave 141$/m);
  assert.match(text, /^Your group: pi · foo \(red\)$/m);
});

test("/browser tells a user of the old unpacked extension to switch to the store, and says nothing of it to a store user", async () => {
  const connected = { result: { browser: "Google Chrome 156" } };
  const old = await browser(connected, "linux", { result: { version: 2, host: 2 } }, `${OLD_ORIGIN}/`)();
  assert.match(old, /^This is the old unpacked Pi Browser, which a later pi stops supporting\. Install Pi Browser from the Chrome Web Store link above, then remove the unpacked copy in chrome:\/\/extensions\.$/m);
  assert.match(old, /^Connected browser: Google Chrome 156$/m);
  assert.doesNotMatch(await browser(connected, "linux", undefined, `${ORIGIN}/`)(), /old unpacked/);
});

test("/browser says plainly when the session has no group yet", async () => {
  const text = await browser({ result: { browser: "Google Chrome 156" } })();
  assert.match(text, /^Connected browser: Google Chrome 156$/m);
  assert.match(text, /^Your group: none yet; it opens on the agent's first navigate\.$/m);
});

test("/browser keeps its other lines and shows the error when the status call fails", async () => {
  const text = await browser({ error: "Unknown browser action: status" })();
  assert.match(text, /^Pi Browser in the Chrome Web Store: https:\/\/chromewebstore\.google\.com\/detail\/kpinkkhkgipfnicemfdgkdhbhacanbfi$/m);
  assert.match(text, /^Chrome: connected, but its status failed: Unknown browser action: status$/m);
});

test("/browser says to update Pi Browser when the extension predates the version handshake", async () => {
  const text = await browser({ error: "Unknown browser action: status" }, "linux", { error: "Unknown browser action: hello" })();
  assert.match(text, /^Pi Browser protocol versions do not match \(pi \d-\d, extension none, native host none; the extension answered "Unknown browser action: hello"\), so update Pi Browser: restart Chrome, or click Update in chrome:\/\/extensions with Developer mode on\. If it is an unpacked copy, install Pi Browser from https:\/\/chromewebstore\.google\.com\/detail\/kpinkkhkgipfnicemfdgkdhbhacanbfi and remove that copy\.$/m);
});

test("/browser says to update pi when the extension only speaks newer protocols", async () => {
  const text = await browser({ result: {} }, "linux", { result: { version: PROTOCOL + 1, max: PROTOCOL + 1, host: PROTOCOL, hostMax: PROTOCOL + 1 } })();
  assert.match(text, new RegExp(`^Pi Browser protocol versions do not match \\(pi \\d-${PROTOCOL}, extension ${PROTOCOL + 1}, native host ${PROTOCOL}-${PROTOCOL + 1}\\), so update pi and restart it\\.$`, "m"));
});

test("/browser says the native host is restarting while pi waits for the extension to restart it", async () => {
  const text = await browser({ result: {} }, "linux", { result: { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL - 1 } })();
  assert.match(text, /^Chrome: Pi Browser is restarting its native host, which is older than this pi needs, once other pi sessions' browser calls finish \(at most 30s\)\.$/m);
});

test("/browser says how to reconnect when no browser is connected", async () => {
  const text = await browser()();
  assert.match(text, /^Chrome: not connected\. Click the Pi Browser toolbar icon.*If it is not installed, install it from the link above\./m);
  assert.match(text, /Snap and Flatpak browsers are not supported\.$/m);
  assert.doesNotMatch(text, /Your group/);
});

test("/browser on Windows says it is not supported until the port transport", async () => {
  assert.match(await browser({ result: { browser: "Google Chrome 156" } }, "win32")(), /^The browser is not supported on Windows until the port transport lands/);
});

test("/browser settings toggles eval confirmation and forgets one or all approved sites", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-browser-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const path = join(dir, "pi-browser", "config.json");
  try {
    let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
    const pi = { on: () => {}, registerTool: () => {}, registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; } } as unknown as ExtensionAPI;
    browserExtension({ platform: "linux" })(pi);
    const notes: string[] = [];
    const menus: string[][] = [];
    const picks: (string | undefined)[] = [];
    const select = async (_title: string, options: string[]) => { menus.push(options); return picks.shift(); };
    const ctx = { hasUI: true, ui: { notify: (text: string) => notes.push(text), select } } as unknown as ExtensionContext;
    const settings = async (...choices: (string | undefined)[]) => { picks.push(...choices); await command("settings", ctx); return notes.splice(0).join("\n"); };

    assert.equal(await settings("Ask before eval: off"), "Eval now asks before running.");
    assert.deepEqual(menus.splice(0), [["Ask before eval: off"]]);
    assert.equal(await settings("Ask before eval: on"), "Eval now runs without asking on approved sites.");
    assert.equal(JSON.parse(await readFile(path, "utf8")).confirmEval, false);

    await writeFile(path, JSON.stringify({ allowedHosts: ["a.test", "b.test"], confirmEval: false }));
    menus.splice(0);
    assert.equal(await settings("Remove an approved site", "a.test"), "Removed a.test; the agent asks before using it again.");
    assert.deepEqual(menus.splice(0), [["Ask before eval: off", "Remove an approved site", "Forget all approved sites (2)"], ["a.test", "b.test"]]);
    assert.equal(await settings("Remove an approved site", undefined), "");
    assert.equal(await settings("Forget all approved sites (1)"), "Forgot all approved sites; the agent asks before using each one again.");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { allowedHosts: [], confirmEval: false });
    assert.equal(await settings(undefined), "");
    await command("nope", ctx);
    assert.equal(notes.splice(0).join(), "Usage: /browser [settings]");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
