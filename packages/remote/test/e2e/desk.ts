import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { fixture } from "../fixture.ts";

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  server.close();
  return address.port;
}

export async function desk(t: TestContext) {
  const home = mkdtempSync("/tmp/pi-pair-");
  const env = { HOME: home, PATH: process.env.PATH, PI_SKIP_VERSION_CHECK: "1", TERM: "xterm-256color" };
  const { origin, app, servers } = fixture(await port(), await port(), await port());
  const clock = ["--import", resolve("test/e2e/clock.ts")];
  const tmux = (...args: string[]) => execFileSync("tmux", ["-f", "/dev/null", "-S", `${home}/tmux`, ...args], { cwd: home, env, timeout: 3000, encoding: "utf8" });
  t.after(() => {
    try { tmux("kill-server"); } catch { /* already stopped */ }
    for (const server of servers) server.close();
    rmSync(home, { recursive: true, force: true });
  });
  function terminal(name: string, ask = false) {
    tmux("new-session", "-d", "-s", name, "-x", "120", "-y", "50", process.execPath, ...clock, resolve("../../node_modules/.bin/pi"), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "-e", resolve("test/e2e/extension.ts"),
      ...ask ? ["-e", resolve("../ask-user/src/index.ts")] : [], "-e", resolve("test/e2e/model.ts"), "--model", "offline/chat");
    const screen = () => tmux("capture-pane", "-pt", name);
    const history = () => tmux("capture-pane", "-pt", name, "-S", "-");
    const keys = (...data: string[]) => tmux("send-keys", "-t", name, ...data);
    return {
      screen, history, keys,
      async enter(line: string) {
        if (line) keys("-l", line);
        await sleep(80);
        keys("Enter");
        await sleep(140);
      },
      async wait(pattern: RegExp) {
        for (let i = 0; i < 80; i++) {
          const match = screen().match(pattern);
          if (match) return match;
          await sleep(80);
        }
        assert.fail(`Expected ${pattern}: ${screen()}`);
      },
    };
  }
  const observed: string[] = [];
  async function login() {
    const child = spawn(process.execPath, [...clock, "src/terminal.ts", "login"], { env: { ...env, PI_REMOTE_RELAY: origin } });
    t.after(() => { child.kill(); });
    child.stderr.on("data", chunk => observed.push(chunk.toString()));
    for await (const chunk of child.stdout) {
      const output = chunk.toString();
      observed.push(output);
      const url = output.match(/http:\/\/\S+/)?.[0];
      if (url) {
        const start = await fetch(url, { redirect: "manual" });
        const cookie = start.headers.get("set-cookie")!.split(";")[0];
        const state = new URL(start.headers.get("location")!).searchParams.get("state");
        const result = await fetch(`${origin}/callback?state=${state}&code=A`, { headers: { cookie } });
        child.stdin.write((await result.text()).trim().split("\n").at(-1) + "\n");
      }
      if (output.includes("is online")) return child;
    }
    assert.fail("Helper stopped");
  }
  const browser = await chromium.launch({ channel: "chrome", env: { ...env, PATH: env.PATH! }, chromiumSandbox: true });
  t.after(async () => browser.close());
  async function client(installed: boolean) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    if (installed) await context.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => console.error(error.message));
    await page.goto(app);
    await page.locator("#login").click();
    await page.getByText("Sign in as A").click();
    await page.getByText(/Computer /).waitFor();
    return page;
  }
  return { home, app, tmux, terminal, observed, login, client };
}
