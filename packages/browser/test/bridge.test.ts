import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agree, Bridge, listenSocket, MAX_SOCKET_PATH, RESTARTING, type BridgeOptions } from "../src/bridge.ts";
import { decoder, encode, MIN_PROTOCOL, PROTOCOL } from "../src/host.js";

const dir = await mkdtemp(join(tmpdir(), "pi-browser-test-"));
const bridges: Bridge[] = [];
let count = 0;
test.after(async () => { for (const bridge of bridges) bridge.close(); await rm(dir, { recursive: true, force: true }); });

function bridge(options: Partial<BridgeOptions> = {}): { server: Bridge; path: string } {
  const path = join(dir, "sessions", `${++count}.sock`);
  const server = new Bridge({ transport: handlers => listenSocket(path, handlers), connectTimeout: 1_000, callTimeout: 1_000, ...options });
  bridges.push(server);
  return { server, path };
}

type Call = { id: number; method: string; params: object; name: string };

async function host(path: string, answer = (socket: Socket, { id, method, params }: Call) => {
  socket.write(encode(method === "fail" ? { id, error: "boom" } : { id, result: { method, params } }));
}, versions: object = { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL, hostMax: PROTOCOL }): Promise<Socket> {
  const socket = connect(path);
  socket.on("data", decoder((call: Call) => {
    if (call.method === "hello") socket.write(encode({ id: call.id, result: versions }));
    else answer(socket, call);
  }));
  await once(socket, "connect");
  return socket;
}

test("a call waits for Chrome, round-trips results and errors", async () => {
  const { server, path } = bridge();
  const call = server.call("echo", { a: 1 });
  await server.listen();
  await host(path);
  assert.deepEqual(await call, { method: "echo", params: { a: 1 } });
  await assert.rejects(server.call("fail", {}), /boom/);
});

test("each call carries the session's current name", async () => {
  let name = "first";
  const { server, path } = bridge({ name: () => name });
  await server.listen();
  const names: string[] = [];
  await host(path, (socket, { id, name }) => { names.push(name); socket.write(encode({ id, result: null })); });
  await server.call("echo", {});
  name = "renamed";
  await server.call("echo", {});
  assert.deepEqual(names, ["first", "renamed"]);
});

test("a stop event from Chrome reaches onStop once the handshake is done", async () => {
  let stops = 0;
  const { server, path } = bridge({ onStop: () => stops++ });
  await server.listen();
  const socket = await host(path);
  await server.call("echo", {});
  socket.write(encode({ event: "stop" }));
  assert.deepEqual(await server.call("echo", {}), { method: "echo", params: {} });
  assert.equal(stops, 1);
});

test("a host that fails the version handshake fails every call and reports the mismatch until it disconnects", async () => {
  const path = join(dir, "sessions", `${++count}.sock`);
  let closed!: () => void;
  const gone = new Promise<void>(resolve => { closed = resolve; });
  const server = new Bridge({ transport: handlers => listenSocket(path, { ...handlers, close: peer => { handlers.close(peer); closed(); } }), callTimeout: 1_000 });
  bridges.push(server);
  const reload = new RegExp(`Pi Browser protocol versions do not match \\(pi ${MIN_PROTOCOL}-${PROTOCOL}, extension 0, native host ${PROTOCOL}\\), so update Pi Browser: restart Chrome, or click Update in chrome://extensions`);
  const waiting = assert.rejects(server.call("echo", {}), reload);
  await server.listen();
  const old = await host(path, undefined, { version: 0, host: PROTOCOL });
  await waiting;
  await assert.rejects(server.call("echo", {}), reload);
  assert.match(server.mismatch!.message, reload);
  assert.equal(server.connected, false);
  old.destroy();
  await gone;
  await host(path);
  assert.deepEqual(await server.call("echo", {}), { method: "echo", params: {} });
  assert.equal(server.mismatch, undefined);
});

test("an extension from before the handshake, which answers hello as an unknown action, is the side to update", async () => {
  const { server, path } = bridge();
  await server.listen();
  const socket = connect(path);
  socket.on("data", decoder(({ id, method }: Call) => socket.write(encode({ id, error: `Unknown browser action: ${method}` }))));
  await assert.rejects(server.call("status", {}), /extension none, native host none; the extension answered "Unknown browser action: hello"\), so update Pi Browser: /);
});

test("any error answer to hello is a sticky mismatch that keeps the host attached instead of making it reconnect", async () => {
  const { server, path } = bridge();
  await server.listen();
  const socket = connect(path);
  let closed = false;
  socket.on("close", () => { closed = true; });
  socket.on("data", decoder(({ id }: Call) => socket.write(encode({ id, error: "Debugging was canceled in Chrome." }))));
  const answered = /native host none; the extension answered "Debugging was canceled in Chrome\."\), so update Pi Browser: /;
  await assert.rejects(server.call("echo", {}), answered);
  await assert.rejects(server.call("echo", {}), answered);
  assert.equal(closed, false);
});

test("pi, the extension and the host use the highest protocol all three speak, or name the side to update", () => {
  assert.equal(agree([2, 3], [2, 3], [2, 3]), 3);
  assert.equal(agree([2, 4], [3, 5], [1, 6]), 4);
  assert.equal(agree([2, 3], [2, 2], [2, 2]), 2, "a 0.3.1 extension and host still speak 2");
  assert.equal(agree([2, 3], [2, 3], [2, 2]), 2, "a stale host that shares a version is used, not restarted");
  assert.equal(agree([3, 3], [1, 2], [2, 3]), "Pi Browser");
  assert.equal(agree([2, 3]), "Pi Browser", "an extension from before the handshake");
  assert.equal(agree([2, 3], [4, 5], [2, 5]), "pi");
  assert.equal(agree([3, 3], [2, 3], [2, 2]), "restart");
  assert.equal(agree([2, 3], [2, 3]), "restart", "a host from before the handshake");
  assert.equal(agree([2, 2], [2, 2], [1, 1]), "Pi Browser", "a 0.3.1 extension cannot restart the host");
  assert.equal(agree([2, 3], [2, 4], [4, 4]), "pi", "a host newer than pi");
  assert.equal(agree([2, 4], [2, 3], [4, 4]), "Pi Browser", "a host newer than the extension");
});

function watched(options: Partial<BridgeOptions> = {}) {
  const path = join(dir, "sessions", `${++count}.sock`);
  const closes: (() => void)[] = [];
  const server = new Bridge({ transport: handlers => listenSocket(path, { ...handlers, close: peer => { handlers.close(peer); closes.shift()?.(); } }), callTimeout: 1_000, ...options });
  bridges.push(server);
  return { server, path, closed: () => new Promise<void>(resolve => closes.push(resolve)) };
}

function restarting(methods: string[]) {
  return (socket: Socket, { id, method }: Call) => {
    methods.push(method);
    if (method === "restart") socket.destroy();
    else socket.write(encode({ id, result: method }));
  };
}

test("a 0.3.1 extension and host answer hello with bare versions, and pi speaks protocol 2 to them", async () => {
  const { server, path } = bridge();
  await server.listen();
  const hellos: object[] = [];
  const socket = connect(path);
  socket.on("data", decoder(({ id, method, params }: Call) => {
    if (method === "hello") hellos.push(params);
    socket.write(encode({ id, result: method === "hello" ? { version: 2, host: 2 } : method }));
  }));
  assert.equal(await server.call("echo", {}), "echo");
  assert.deepEqual(hellos, [{ version: MIN_PROTOCOL, max: PROTOCOL }]);
});

test("an extension newer than pi fails calls with update pi", async () => {
  const { server, path } = bridge();
  await server.listen();
  await host(path, undefined, { version: PROTOCOL + 1, max: PROTOCOL + 2, host: MIN_PROTOCOL, hostMax: PROTOCOL + 2 });
  await assert.rejects(server.call("echo", {}), new RegExp(`^Error: Pi Browser protocol versions do not match \\(pi ${MIN_PROTOCOL}-${PROTOCOL}, extension ${PROTOCOL + 1}-${PROTOCOL + 2}, native host ${MIN_PROTOCOL}-${PROTOCOL + 2}\\), so update pi and restart it\\.$`));
});

test("a host older than pi needs is restarted through the extension, and the waiting call goes through the new host", async () => {
  const { server, path, closed } = watched({ connectTimeout: 1_000 });
  await server.listen();
  const methods: string[] = [];
  const restarted = closed();
  const call = server.call("echo", {});
  await host(path, restarting(methods), { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL - 1 });
  await restarted;
  await host(path, restarting(methods));
  assert.equal(await call, "echo");
  assert.deepEqual(methods, ["restart", "echo"]);
});

test("a call waiting for a new host that does not come says the host is restarting once, then that Chrome is not connected", async () => {
  const { server, path } = bridge({ connectTimeout: 20 });
  await server.listen();
  await host(path, restarting([]), { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL - 1 });
  await assert.rejects(server.call("echo", {}), { message: `${RESTARTING} Try again in a moment.` });
  assert.equal(server.restarting, false);
  await assert.rejects(server.call("echo", {}), /^Error: Chrome extension is not connected\. Click the Pi Browser toolbar icon/);
});

test("a host still too old after one restart is not restarted again, and says to update pi", async () => {
  const { server, path, closed } = watched({ connectTimeout: 1_000 });
  await server.listen();
  const methods: string[] = [];
  const old = { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL - 1 };
  const restarted = closed();
  const call = assert.rejects(server.call("echo", {}), new RegExp(`\\(pi ${MIN_PROTOCOL}-${PROTOCOL}, extension ${MIN_PROTOCOL}-${PROTOCOL}, native host ${MIN_PROTOCOL - 1}; restarting the native host did not help\\), so update pi and restart it\\.$`));
  await host(path, restarting(methods), old);
  await restarted;
  await host(path, restarting(methods), old);
  await call;
  assert.deepEqual(methods, ["restart"]);
});

test("a bridge closed while a host restart is pending asks for a restart again when it listens again", async () => {
  const { server, path } = bridge();
  const methods: string[] = [];
  let asked!: () => void;
  const old = { version: MIN_PROTOCOL, max: PROTOCOL, host: MIN_PROTOCOL - 1 };
  for (let round = 0; round < 2; round++) {
    const restart = new Promise<void>(resolve => { asked = resolve; });
    await server.listen();
    await host(path, (_socket, { method }) => { methods.push(method); asked(); }, old);
    await restart;
    server.close();
  }
  assert.deepEqual(methods, ["restart", "restart"]);
});

test("a 0.3.1 extension is never asked to restart a host too old for pi, and is the side to update", async () => {
  const { server, path } = bridge();
  await server.listen();
  const methods: string[] = [];
  await host(path, restarting(methods), { version: 2, host: 1 });
  await assert.rejects(server.call("echo", {}), /\(pi \d-\d, extension 2, native host 1\), so update Pi Browser: /);
  assert.deepEqual(methods, []);
});

test("a host that never answers hello is dropped, not taken for a mismatch, and the next host serves the waiting call", async () => {
  const path = join(dir, "sessions", `${++count}.sock`);
  let closed!: () => void;
  const gone = new Promise<void>(resolve => { closed = resolve; });
  const server = new Bridge({ transport: handlers => listenSocket(path, { ...handlers, close: peer => { handlers.close(peer); closed(); } }), callTimeout: 50 });
  bridges.push(server);
  await server.listen();
  const call = server.call("echo", {});
  connect(path);
  await gone;
  assert.equal(server.mismatch, undefined);
  await host(path);
  assert.deepEqual(await call, { method: "echo", params: {} });
});

test("a call fails when Chrome never connects", async () => {
  const { server } = bridge({ connectTimeout: 20 });
  await assert.rejects(server.call("echo", {}), /not connected\. Click the Pi Browser toolbar icon in Chrome to reconnect\. If it is not installed, install it from https:\/\/chromewebstore\.google\.com\/detail\/kpinkkhkgipfnicemfdgkdhbhacanbfi\.$/);
});

test("a second host connection is refused while one is live", async () => {
  const { server, path } = bridge();
  await server.listen();
  await host(path);
  const second = await host(path);
  await once(second, "close");
  assert.deepEqual(await server.call("echo", {}), { method: "echo", params: {} });
});

test("a host disconnect fails pending calls", async () => {
  const { server, path } = bridge();
  await server.listen();
  await host(path, socket => socket.destroy());
  await assert.rejects(server.call("echo", {}), /disconnected/);
});

test("the socket replaces a stale one, is user-only in a user-only folder, and is removed on close", async () => {
  const { server, path } = bridge();
  await mkdir(join(dir, "sessions"), { recursive: true });
  await chmod(join(dir, "sessions"), 0o755);
  await writeFile(path, "stale");
  await server.listen();
  assert.ok((await stat(path)).isSocket());
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "sessions"))).mode & 0o777, 0o700);
  await host(path);
  assert.deepEqual(await server.call("echo", {}), { method: "echo", params: {} });
  assert.ok(server.connected);
  server.close();
  assert.equal(existsSync(path), false);
  await assert.rejects(new Promise((resolve, reject) => connect(path).once("connect", resolve).once("error", reject)), /ENOENT/);
});

test("a second pi with the same session fails clearly and leaves the live socket alone", async () => {
  const path = join(dir, "sessions", `${++count}.sock`);
  let probed!: () => void;
  const probe = new Promise<void>(resolve => { probed = resolve; });
  const server = new Bridge({ transport: handlers => listenSocket(path, { ...handlers, close: peer => { handlers.close(peer); probed(); } }), callTimeout: 1_000 });
  const twin = new Bridge({ transport: handlers => listenSocket(path, handlers) });
  bridges.push(server, twin);
  await server.listen();
  await assert.rejects(twin.listen(), /Another pi process with this session is using the browser socket .*\.sock/);
  await probe;
  await host(path);
  assert.deepEqual(await server.call("echo", {}), { method: "echo", params: {} });
});

test("a socket path at the OS limit listens, and one byte over fails naming the path", async () => {
  const at = (length: number) => join(dir, `${"s".repeat(length - dir.length - 6)}.sock`);
  const close = await listenSocket(at(MAX_SOCKET_PATH), { open: () => {}, message: () => {}, close: () => {} });
  close();
  const long = at(MAX_SOCKET_PATH + 1);
  await assert.rejects(listenSocket(long, { open: () => {}, message: () => {}, close: () => {} }),
    { message: `The browser socket path is ${MAX_SOCKET_PATH + 1} bytes, over the ${MAX_SOCKET_PATH}-byte limit on this OS: ${long}` });
});

test("a bridge closed while it starts does not keep listening", async () => {
  const { server, path } = bridge();
  const listening = server.listen();
  server.close();
  await assert.rejects(listening, /closed/);
  assert.equal(existsSync(path), false);
});
