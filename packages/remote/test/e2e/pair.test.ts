import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Page } from "playwright-core";
import QRCode from "qrcode";
import WebSocket from "ws";
import { publicKey } from "../../src/protocol.ts";
import { fixture } from "../fixture.ts";

async function port() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  server.close();
  return address.port;
}

test("paired apps follow live Pi shares; only the approved phone can prompt, steer and stop", { timeout: 90000 }, async t => {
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
  function terminal(name: string) {
    tmux("new-session", "-d", "-s", name, "-x", "120", "-y", "50", process.execPath, ...clock, resolve("../../node_modules/.bin/pi"), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "-e", resolve("test/e2e/extension.ts"),
      "-e", resolve("test/e2e/model.ts"), "--model", "offline/chat");
    const screen = () => tmux("capture-pane", "-pt", name);
    return {
      screen,
      async enter(line: string) {
        if (line) tmux("send-keys", "-t", name, "-l", line);
        await sleep(80);
        tmux("send-keys", "-t", name, "Enter");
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
  const one = terminal("one"), two = terminal("two");
  const observed: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    const original = console[method];
    t.mock.method(console, method, (...args: unknown[]) => { observed.push(args.join(" ")); original(...args); });
  }
  const emit = WebSocket.prototype.emit;
  t.mock.method(WebSocket.prototype, "emit", function (this: WebSocket, event: string, ...args: unknown[]) {
    if (event === "message") observed.push(String(args[0]));
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const replacement = await publicKey(await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]));
  let substitute = false;
  let interrupt = false;
  let capture = false, replay = false;
  let captured: string | undefined;
  let commands = 0;
  let hideLogout = false;
  let oldLogin: string | undefined;
  const send = WebSocket.prototype.send;
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, data: string) {
    const frame = JSON.parse(data);
    observed.push(data);
    if (hideLogout && frame.event === 'logout') {
      oldLogin = frame.login;
      return;
    }
    if (oldLogin && frame.event === 'connect') frame.login = oldLogin;
    if (interrupt && frame.ct) {
      interrupt = false;
      this.terminate();
      return;
    }
    if (frame.event === "data") {
      const request = JSON.parse(frame.data);
      if (request.ct) {
        commands++;
        if (capture) {
          capture = false;
          captured = frame.data;
          interrupt = true;
          send.call(this, data, {}); // replay the same authenticated frame
        }
      } else if (replay && !request.pair) {
        replay = false;
        const socket = this;
        setTimeout(() => send.call(socket, JSON.stringify({ ...frame, data: captured }), {}), 400);
      }
      if (substitute && request.pair) {
        request.key = replacement;
        frame.data = JSON.stringify(request);
        substitute = false;
      }
    }
    send.call(this, JSON.stringify(frame), {});
  });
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
  let host = await login();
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
  const tab = await client(false);
  assert.equal(await tab.getByRole("button", { name: "Open" }).count(), 0);
  const other = await client(true);
  let phone = await client(true);
  async function open(page: Page) {
    await page.getByRole("button", { name: "Open" }).click();
  }
  await open(other);
  await other.locator("#scan").waitFor();
  await checkCameraRestarts(other);
  async function pair(qr = false) {
    await open(phone);
    await phone.locator("#code").waitFor();
    await one.enter("/remote pair");
    await one.wait(/Local phone label/);
    await one.enter("Desk phone");
    const code = (await one.wait(/Or enter: ([A-F0-9-]{39})/))[1];
    if (qr) {
      const qr = await QRCode.toBuffer(`PIREMOTE:${code.replaceAll("-", "")}`, { width: 320 });
      await phone.route("**/fake-camera.png", route => route.fulfill({ body: qr, contentType: "image/png" }));
      await phone.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 320;
        const img = new Image();
        img.src = '/fake-camera.png';
        await img.decode();
        const ctx = canvas.getContext("2d")!;
        navigator.mediaDevices.getUserMedia = async () => {
          const stream = canvas.captureStream(10);
          setTimeout(() => ctx.drawImage(img, 0, 0), 80);
          return stream;
        };
      });
      await phone.locator("#scan").click();
    } else {
      await phone.locator("#code").fill(code);
      await phone.getByText("Pair phone").click();
    }
    return code;
  }
  async function approve() {
    const pin = await phone.getByText(/Enter \d{8}/).textContent();
    await one.enter(pin!.match(/\d{8}/)![0]);
    const result = await phone.getByText(/Phone .* ·/).textContent();
    return result!.split(" ")[1];
  }
  async function clearKeys() {
    await phone.evaluate(() => new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("pi-remote");
      request.onsuccess = () => resolve();
      request.onerror = reject;
    }));
  }
  await phone.evaluate(() => {
    IDBObjectStore.prototype.add = () => { throw new Error("Storage unavailable"); };
  });
  await pair();
  await phone.getByText(/Could not save/).waitFor();
  await one.wait(/Request failed/);
  assert.equal(await phone.getByText(/Enter \d{8}/).count(), 0);
  await phone.reload();
  await pair();
  await phone.getByText(/Enter \d{8}/).waitFor();
  await phone.reload();
  await open(phone);
  await phone.getByText(/Disconnected/).waitFor();
  await two.enter("/remote revoke");
  await two.wait(/No paired phones/);
  await clearKeys();
  substitute = true;
  const firstCode = await pair();
  await phone.getByText(/Disconnected/).waitFor();
  assert(!substitute);
  assert.equal(await phone.getByText(/Enter \d{8}/).count(), 0);
  await phone.locator("#code").fill(firstCode);
  await phone.getByText("Pair phone").click();
  const pin = await phone.getByText(/Enter \d{8}/).textContent();
  interrupt = true;
  await one.enter(pin!.match(/\d{8}/)![0]);
  await one.wait(/Paired Desk phone/);
  await phone.getByText(/Disconnected/).waitFor();
  assert(!interrupt);
  const restart = async () => {
    const context = phone.context();
    await phone.close();
    phone = await context.newPage();
    phone.setDefaultTimeout(5000);
    await phone.goto(app);
    await open(phone);
  };
  await restart();
  await phone.getByText(/No shared terminals/).waitFor();
  const ended = once(host, "exit");
  host.kill();
  await ended;
  host = await login();
  await restart();
  await phone.getByText(/No shared terminals/).waitFor();
  const unique = `private-${crypto.randomUUID()}`;
  await one.enter(`/name ${unique}`);
  await one.enter("/remote share");
  await one.wait(/Shared with paired phones/);
  await phone.getByText(unique, { exact: false }).waitFor();
  await clearKeys();
  await restart();
  await phone.locator("#code").waitFor();
  assert(!await phone.getByText(unique).count());
  await phone.getByText("Sign out").click();
  await phone.locator("#login").click();
  await phone.getByText("Sign in as A").click();
  await open(phone);
  await phone.locator("#code").waitFor();
  assert(!await phone.getByText(unique).count());
  await pair(true);
  const device = await approve();
  await phone.getByText(unique).click();
  await two.enter("/name second-terminal");
  await two.enter("/remote share");
  await phone.getByText(/second-terminal · Idle/).waitFor();
  assert.equal(await phone.getByText(unique).getAttribute("aria-pressed"), "true");
  await open(other);
  await other.locator("#code").waitFor();
  assert.equal(await other.locator("#shares button").count(), 0);
  const alpha = 'Alpha <img src=x onerror="alert(1)">';
  const beta = 'Beta private prompt';
  const chat = phone.locator('#messages article p');
  await phone.getByText(/second-terminal/).click();
  await two.enter(beta);
  await two.wait(/Beta complete/);
  await phone.getByText('Beta complete').waitFor();
  await one.enter(alpha);
  await one.wait(/First fragment/);
  await phone.getByText(unique).click();
  await phone.getByText('First fragment', { exact: true }).waitFor();
  assert.deepEqual(await chat.allTextContents(), [alpha, 'First fragment']);
  assert.equal(await phone.locator('#messages img').count(), 0);
  const reply = 'First fragment and second fragment';
  await one.wait(/First fragment and second fragment/);
  await one.wait(/Private desk question/);
  await phone.getByText(/Answer in the terminal/).waitFor();
  assert.equal(await phone.locator('#tools').textContent(), 'local_check · Running');
  assert.deepEqual(await chat.allTextContents(), [alpha, reply]);
  assert(!await phone.getByText(/Private desk question/).count());
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('Beta complete').waitFor();
  assert.deepEqual(await chat.allTextContents(), [beta, 'Beta complete']);
  assert.equal(await phone.locator('#tools').textContent(), '');
  assert(await phone.locator('#waiting').isHidden());
  await phone.context().setOffline(true);
  await phone.getByText(/Offline/).first().waitFor();
  assert.equal(await chat.count(), 0);
  // HTTP presence recovers first. Drop the first snapshot on the new
  // WebSocket before the phone receives it, with navigator.onLine true.
  interrupt = true;
  await phone.context().setOffline(false);
  await phone.getByText('Beta complete').waitFor({ timeout: 10000 });
  assert(!interrupt);
  assert.deepEqual(await chat.allTextContents(), [beta, 'Beta complete']);
  await phone.getByText(unique).click();
  await phone.getByText(/Answer in the terminal/).waitFor();
  assert.match(one.screen(), /Private desk question/);
  assert.equal(two.screen().split('Beta complete').length, 2);
  const background = (hidden: boolean) => phone.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await background(true);
  assert.equal(await chat.count(), 0);
  await one.enter('Private answer');
  await one.wait(/Alpha complete/);
  await background(false);
  await phone.getByText('Alpha complete').waitFor();
  assert.deepEqual(await chat.allTextContents(), [alpha, reply, 'Alpha complete']);
  assert.equal(await phone.locator('#tools').textContent(), 'local_check · Done');
  assert(await phone.locator('#waiting').isHidden());
  assert.equal(await other.locator('#messages article').count(), 0);
  const row = await chat.first().elementHandle();
  await one.enter('/name temporary-name');
  await phone.getByText(/temporary-name/).waitFor();
  assert(await row.evaluate(node => node.isConnected), 'unchanged chat survives a new summary snapshot');
  await one.enter(`/name ${unique}`);
  await phone.getByText(unique).waitFor();
  assert.equal(two.screen().split('Beta complete').length, 2);
  assert(!two.screen().includes('Alpha'));
  assert(!one.screen().includes('Beta'));
  const approveControl = async (terminal: typeof one) => {
    await terminal.enter('/remote control');
    await terminal.wait(/Allow control of this terminal/);
    await terminal.enter('');
    await terminal.wait(/12 hours/);
    assert.match(terminal.screen(), /Pi’s tools/);
    await terminal.enter('');
    await terminal.wait(new RegExp(`Control: Desk phone · ${device} until`));
    await phone.locator('#control').waitFor();
  };
  const input = phone.locator('textarea');
  const submit = async (text: string, action = 'Send prompt') => {
    await input.fill(text);
    await phone.getByRole('button', { name: action, exact: true }).click();
  };
  assert(await input.isHidden());
  await approveControl(one);
  await submit('Mobile run one');
  await phone.getByText('Working remotely', { exact: true }).waitFor();
  await phone.getByText(/Pi started the message/).waitFor();
  await one.wait(/Mobile run one/);
  await submit('Private steer once', 'Steer');
  await phone.getByText(/Message: Pending/).waitFor();
  tmux('send-keys', '-t', 'one', '-l', 'unsent draft');
  await phone.locator('#stop').click();
  await phone.getByText(/Stop: Refused.*Input pending/).waitFor();
  await phone.getByText('Private steer once', { exact: true }).waitFor();
  await phone.getByText('Steered in the original run').waitFor();
  await one.wait(/Steered in the original run/);
  await phone.getByText(/Pi started the message/).waitFor();
  assert.equal((await chat.allTextContents()).filter(s => s === 'Private steer once').length, 1);
  assert.equal(one.screen().split('Private steer once').length, 2);
  await one.wait(/unsent draft/);
  await submit('Mobile run two');
  await phone.getByText('Working remotely', { exact: true }).waitFor();
  await phone.locator('#stop').click();
  await phone.getByText(/Run stopped/).waitFor();
  await one.wait(/Operation aborted/);
  await one.wait(/unsent draft/);
  await phone.getByText(/Send prompt/).waitFor();
  assert(!two.screen().includes('Mobile run') && !two.screen().includes('Private steer'));
  // Exercise Pi's own steering queue too, not just a pending phone steer.
  tmux('send-keys', '-t', 'one', 'C-u');
  await submit('Mobile run three');
  await phone.getByText(/Mobile run three/).waitFor();
  await phone.getByRole('button', { name: 'Steer', exact: true }).waitFor();
  await one.enter('Queued from desk');
  tmux('send-keys', '-t', 'one', '-l', 'unsent draft');
  await phone.locator('#stop').click();
  await phone.getByText(/Stop: Refused.*Input pending/).waitFor();
  await phone.getByText('Queued from desk', { exact: true }).waitFor();
  await phone.getByText(/Send prompt/).waitFor();
  await one.enter('');
  await phone.getByText('unsent draft', { exact: true }).waitFor();
  assert.equal((await chat.allTextContents()).filter(s => s.includes('Queued from desk')).length, 1);
  const count = commands;
  capture = true;
  await submit('Private single delivery');
  await one.wait(/Private single delivery/);
  await phone.getByText(/Delivery uncertain/).waitFor();
  assert(captured);
  await phone.getByText('Private single delivery', { exact: true }).waitFor({ timeout: 10000 });
  await phone.getByText(/Pi started the message/).waitFor();
  replay = true;
  await background(true);
  await background(false);
  await phone.getByText(/Access denied/).waitFor();
  assert(!replay);
  await open(phone);
  await phone.getByText(unique).click();
  await phone.getByText('Private single delivery', { exact: true }).waitFor();
  assert.equal(one.screen().split('Private single delivery').length, 2);
  assert.equal(commands, count + 1, 'no automatic retry');
  await phone.locator('#control').waitFor();
  writeFileSync(`${home}/pause-startup`, 'expiry');
  await submit('Blocked startup expiry');
  await one.wait(/Pausing startup: expiry/);
  tmux('send-keys', '-t', 'one', '-l', 'draft during expiry');
  writeFileSync(`${home}/advance-clock`, '');
  writeFileSync(`${home}/release-expiry`, '');
  await phone.getByText(/Read only/).waitFor();
  await phone.getByText('[Remote prompt cancelled]', { exact: true }).waitFor();
  await one.wait(/draft during expiry/);
  await one.enter('');
  await phone.getByText('draft during expiry', { exact: true }).waitFor();
  assert(!existsSync(`${home}/unauthorized`));
  await background(true);
  await background(false);
  await phone.getByText('Private single delivery').waitFor();
  assert(await input.isHidden());
  await approveControl(one);
  await submit('Private renewed prompt');
  await one.wait(/Private renewed prompt/);
  await phone.getByText('Private renewed prompt').waitFor();
  await one.enter('Hold settlement');
  await one.wait(/Pausing settlement/);
  await phone.getByText('Hold settlement', { exact: true }).waitFor();
  await submit('Forbidden deferred');
  await phone.getByText(/Message: Pending/).waitFor();
  await sleep(300);
  writeFileSync(`${home}/release-settlement`, '');
  await phone.getByText(/Pi was still finishing a run/).waitFor();
  assert(!one.screen().includes('Forbidden deferred'));
  writeFileSync(`${home}/pause-startup`, 'reload');
  await submit('Blocked startup reload');
  await one.wait(/Pausing startup: reload/);
  await one.enter('/reload');
  await one.wait(/Reloaded keybindings/);
  await phone.getByText(unique).waitFor({ state: 'detached' });
  await one.enter('/remote share');
  await phone.getByText(unique).click();
  await approveControl(one);
  writeFileSync(`${home}/release-reload`, '');
  await phone.getByText('[Remote prompt cancelled]', { exact: true }).nth(1).waitFor();
  assert(!(await chat.allTextContents()).includes('Blocked startup reload'));
  await one.enter('Desk after reload');
  await phone.getByText('Desk after reload', { exact: true }).waitFor();
  writeFileSync(`${home}/pause-startup`, 'disabled');
  await submit('Blocked startup disabled');
  await one.wait(/Pausing startup: disabled/);
  writeFileSync(`${home}/disable-remote`, '');
  await one.enter('/reload');
  await phone.getByText(unique).waitFor({ state: 'detached' });
  await one.wait(/Reloaded keybindings/);
  writeFileSync(`${home}/release-disabled`, '');
  await one.wait(/Only an opaque ticket arrived/);
  assert(!one.screen().includes('Blocked startup disabled'));
  rmSync(`${home}/disable-remote`);
  assert(!existsSync(`${home}/unauthorized`));
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('Beta complete').waitFor();
  assert(await input.isHidden());
  assert.deepEqual(await chat.allTextContents(), [beta, 'Beta complete']);
  await two.enter("/remote unshare");
  await phone.getByText(/second-terminal/).waitFor({ state: "detached" });
  assert(!two.screen().includes("Shared with paired phones"));
  await two.enter("/remote share");
  await phone.getByText(/second-terminal/).waitFor();
  await one.enter("/new");
  await phone.getByText(unique).waitFor({ state: "detached" });
  assert.equal(await chat.count(), 0);
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('Beta complete').waitFor();
  assert.deepEqual(await chat.allTextContents(), [beta, 'Beta complete']);
  await one.enter("/name replacement-session");
  assert(!one.screen().includes("Shared with paired phones"));
  assert.equal(await phone.locator("#shares button").count(), 1);
  await approveControl(two);
  writeFileSync(`${home}/pause-startup`, 'logout');
  await submit('Blocked startup logout');
  await two.wait(/Pausing startup: logout/);
  await phone.getByText('Sign out').click();
  await phone.locator('#login').waitFor();
  assert(!two.screen().includes('Control: Desk phone'));
  writeFileSync(`${home}/release-logout`, '');
  await two.wait(/operation (was )?aborted/i);
  await phone.locator('#login').click();
  await phone.getByText('Sign in as A').click();
  await open(phone);
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('[Remote prompt cancelled]', { exact: true }).waitFor();
  assert(!existsSync(`${home}/unauthorized`));
  await approveControl(two);
  const epoch = await phone.evaluate(() => localStorage.getItem('pi-remote-login')!.split(':')[1]);
  hideLogout = true;
  await phone.getByText('Sign out').click();
  await phone.locator('#login').click();
  await phone.getByText('Sign in as A').click();
  await open(phone);
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('Beta complete').waitFor();
  assert(await input.isHidden());
  assert(oldLogin, 'relay hid the logout and reused its old login ID');
  assert(!two.screen().includes('Control: Desk phone'));
  assert(!observed.some(frame => frame.includes(epoch)));
  hideLogout = false;
  oldLogin = undefined;
  await approveControl(two);
  // Even a failed logout must discard the epoch before any HTTP response.
  await phone.route('**/v1/logout*', route => route.abort(), { times: 1 });
  await phone.getByText('Sign out').click();
  await phone.getByText(/Could not confirm sign-out/).waitFor();
  assert.equal(await phone.evaluate(() => localStorage.getItem('pi-remote-login')), null);
  await phone.reload();
  await open(phone);
  await phone.getByText(/second-terminal/).click();
  await phone.getByText('Beta complete').waitFor();
  assert(await input.isHidden());
  assert(!two.screen().includes('Control: Desk phone'));
  await approveControl(two);
  writeFileSync(`${home}/pause-steer`, '');
  await submit('Mobile run revoke');
  await phone.getByText('Working remotely', { exact: true }).waitFor();
  await submit('Revoked steering instructions', 'Steer');
  await two.wait(/Steer queued in Pi/);
  await phone.getByText(/Message: Pending/).waitFor();
  await two.enter("/remote revoke");
  await two.wait(new RegExp(`Desk phone · \\d{4}-\\d{2}-\\d{2} · ${device}`));
  tmux("send-keys", "-t", "two", "Down");
  await two.enter("");
  await two.wait(new RegExp(`Disconnect Desk phone .*${device}`));
  await two.enter("");
  await phone.getByText(/Access denied/).waitFor();
  assert(await input.isHidden());
  assert(!two.screen().includes('Control: Desk phone'));
  writeFileSync(`${home}/release-steer`, '');
  await two.wait(/Steer was withheld/);
  assert(!two.screen().includes('Revoked steering instructions'));
  assert(!existsSync(`${home}/unauthorized`));
  assert.equal(await chat.count(), 0);
  assert.equal(await phone.locator("#shares button").count(), 0);
  await restart();
  await phone.getByText(/Disconnected/).waitFor();
  assert.equal(await phone.locator("#shares button").count(), 0);
  // Re-pair the revoked client and a second client with the same local label.
  await pair();
  await approve();
  const first = phone;
  phone = other;
  await pair();
  await approve();
  for (const page of [first, other]) await page.getByText(/second-terminal/).waitFor();
  for (const cancel of [true, false]) {
    await two.enter("/remote revoke");
    await two.wait(/Revoke all phones/);
    tmux("send-keys", "-t", "two", "Down", "Down", "Down");
    await two.enter("");
    await two.wait(/Disconnect all phones for @A/);
    if (cancel) {
      tmux("send-keys", "-t", "two", "Escape");
      await sleep(300);
      await two.enter("/name still-shared");
      for (const page of [first, other]) await page.getByText(/still-shared/).waitFor();
    } else {
      await two.enter("");
      await two.wait(/All phones revoked/);
      for (const page of [first, other]) {
        await page.getByText(/Disconnected/).waitFor();
        assert.equal(await page.locator("#shares button").count(), 0);
        await open(page);
        await page.getByText(/Disconnected/).waitFor();
      }
    }
  }
  const exit = once(host, "exit");
  host.kill();
  await exit;
  await two.wait(/Sharing stopped/);
  await login();
  await restart();
  await phone.getByText(/Disconnected/).waitFor();
  assert.equal(await phone.locator("#shares button").count(), 0);
  assert(observed.some(frame => frame.includes('"ct"')));
  for (const frame of observed) {
    assert(!frame.includes(unique) && !frame.includes("second-terminal") && !frame.includes("replacement-session"));
    assert(!frame.includes(firstCode.replaceAll("-", "")) && !frame.includes("Desk phone"));
    assert(!/Alpha|Beta private|First fragment|local_check|Private (desk|steer|single|expired|renewed)|Mobile run|Secret tool/.test(frame));
  }
});

async function checkCameraRestarts(page: Page) {
  await page.evaluate(async () => {
    const video = document.querySelector('video')!;
    const scan = document.querySelector<HTMLButtonElement>('#scan')!;
    const timers = new Set<number>();
    Object.assign(window, {
      setInterval() { const id = timers.size + 1; timers.add(id); return id; },
      clearInterval(id: number) { timers.delete(id); },
    });
    video.play = async () => {};
    function start() {
      const stream = document.createElement('canvas').captureStream();
      let grant!: (stream: MediaStream) => void, reject!: (reason: Error) => void;
      navigator.mediaDevices.getUserMedia = () => new Promise((resolve, deny) => { grant = resolve; reject = deny; });
      const finished = scan.onclick!(new PointerEvent('click'));
      return {
        stream,
        live: () => stream.getTracks().some(track => track.readyState === 'live'),
        async settle(deny = false) {
          if (deny) reject(new Error('Denied'));
          else grant(stream);
          await finished;
        },
      };
    }
    for (const order of ['old first', 'new first', 'old denied', 'stop both']) {
      const old = start();
      scan.click();
      const active = start();
      if (order === 'stop both') scan.click();
      if (order === 'old first') await old.settle();
      await active.settle();
      if (order !== 'old first') await old.settle(order === 'old denied');
      if (order === 'old denied') old.stream.getTracks().forEach(track => track.stop());
      if (old.live()) throw new Error(`Superseded camera still active: ${order}`);
      if (order !== 'stop both') {
        if (!active.live() || video.srcObject !== active.stream || timers.size !== 1) throw new Error(`Lost current scan: ${order}`);
        scan.click();
      }
      if (active.live() || video.srcObject || timers.size) throw new Error(`Scanner did not stop: ${order}`);
    }
  });
  await page.reload();
}
