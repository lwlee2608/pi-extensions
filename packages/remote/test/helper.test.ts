import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import test from "node:test";
import { secret } from "../src/auth.ts";
import { devices } from "../src/devices.ts";
import { helper } from "../src/helper.ts";
import { open, publicKey, seal } from "../src/protocol.ts";

const newKeys = () => crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
const origin = "https://relay.test";
const account = { id: 1, login: "A" };

function terminal() {
  const events = new EventEmitter();
  return Object.assign(events, {
    setTimeout() {},
    write(line: string) { events.emit("reply", JSON.parse(line)); return true; },
    end() { events.emit("close"); },
    destroy() { this.end(); },
  }) as unknown as Socket;
}

test("approval requires one live invitation, a matching phone number and the original local connection", async t => {
  const directory = mkdtempSync("/tmp/pi-invite-");
  const relay = new EventEmitter();
  const computer = secret();
  const host = await helper(directory, origin, account, computer, frame => relay.emit("frame", frame));
  const client = terminal();
  t.after(() => { client.destroy(); host.stop(); rmSync(directory, { force: true, recursive: true }); });
  const keys = await newKeys();
  const pin = "12345678";
  const nonce = crypto.randomUUID();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  async function invite() {
    const sent = once(client, "reply");
    host.local(client, { type: "invite" });
    return (await sent)[0].code;
  }
  async function request(code: string, override = {}) {
    const id = secret();
    const hello = once(relay, "frame");
    host.remote({ event: "connect", id });
    const { message: { key, challenge } } = (await hello)[0];
    const channel = { challenge, computer, account: account.id, ...override };
    const box = await seal(keys, key, channel, "phone", { nonce, pin }, code);
    const reply = once(relay, "frame");
    host.remote({ event: "data", id, data: JSON.stringify({ key: await publicKey(keys), pair: true, box }) });
    const { message } = (await reply)[0];
    if (message === null) return false;
    const response = await open(keys, key, channel, "computer", message, code);
    assert.deepEqual(response, { nonce, confirm: true });
    return true;
  }
  const code = await invite();
  assert(!await request(code, { account: 2 }));
  assert(!await request(code, { computer: secret() }));
  assert(!await request(code, { challenge: secret() }));
  for (let i = 0; i < 2; i++) assert(!await request("0".repeat(32)));
  assert(!await request(code), "a sixth try cannot redeem even the correct code");
  client.destroy();
  assert(await request(await invite()));
  const approve = { type: "approve", pin, label: "Work phone" };
  assert.throws(() => host.local(terminal(), approve));
  assert.throws(() => host.local(client, { ...approve, pin: "00000000" }));
  client.destroy();
  assert(await request(await invite()));
  now += 120000;
  assert.throws(() => host.local(client, approve));
  client.destroy();
  assert.deepEqual((await devices(directory, origin, 1)).list(), []);
  const accepted = await invite();
  assert(await request(accepted));
  const list = once(relay, "frame");
  host.local(client, approve);
  await list;
  assert.throws(() => host.local(client, approve));
  assert(!await request(accepted));
  assert.equal((await devices(directory, origin, 1)).list().length, 1);
  const pending = await invite();
  host.local(terminal(), { type: "revoke", id: "all" });
  assert(!await request(pending), "revoke-all cancels outstanding invitations");
  assert.deepEqual((await devices(directory, origin, 1)).list(), []);
});

test("only the selected conversation is sent, with bounded snapshots even at the share limit", async t => {
  const directory = mkdtempSync("/tmp/pi-chat-");
  const keys = await newKeys();
  const phoneKey = await publicKey(keys);
  (await devices(directory, origin, account.id)).add(phoneKey, "test");
  const computer = secret();
  const relay = new EventEmitter();
  const host = await helper(directory, origin, account, computer, frame => relay.emit("frame", frame));
  t.after(() => { host.stop(); rmSync(directory, { force: true, recursive: true }); });
  const clients = Array.from({ length: 16 }, () => terminal());
  function update(client: Socket, suffix: string, type = "update") {
    const conversation = { messages: [{ role: "user", text: "x".repeat(14800) + suffix }], tools: [], waiting: false };
    host.local(client, { type, busy: true, name: "\0".repeat(128), conversation });
  }
  clients.forEach((client, i) => update(client, `private-${i}`, "share"));
  async function connect(selected?: string) {
    const id = secret();
    const hello = once(relay, "frame");
    host.remote({ event: "connect", id });
    const { message: { key, challenge } } = (await hello)[0];
    const channel = { challenge, computer, account: account.id };
    const box = await seal(keys, key, channel, "phone", { nonce: crypto.randomUUID(), selected });
    async function read() {
      const [frame] = await once(relay, "frame");
      assert.equal(frame.id, id);
      assert(Buffer.byteLength(JSON.stringify(frame)) <= 32768);
      return open(keys, key, channel, "computer", frame.message);
    }
    const first = read();
    host.remote({ event: "data", id, data: JSON.stringify({ key: phoneKey, pair: false, box }) });
    return { id, first: await first, read };
  }
  const list = await connect();
  assert.equal(list.first.shares.length, 16);
  assert(!JSON.stringify(list.first).includes("private-"));
  host.remote({ event: "close", id: list.id });
  const live = await connect(list.first.shares[0].id);
  assert(live.first.conversation.messages[0].text.endsWith("private-0"));
  assert(!JSON.stringify(live.first).includes("private-1"));
  const next = live.read();
  for (let i = 0; i < 100; i++) update(clients[0], String(i));
  const latest = await next;
  assert(latest.seq > live.first.seq && latest.conversation.messages[0].text.endsWith("99"));
  clients[0].destroy();
  const closed = await live.read();
  assert.equal(closed.shares.length, 15);
  assert.equal(closed.conversation, undefined);
});

test("protected computer key and phone approvals persist only within one service and account", async t => {
  const directory = mkdtempSync("/tmp/pi-devices-");
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const original = await devices(directory, origin, 1);
  const key = await publicKey(await newKeys());
  for (const label of ["", " ", "a".repeat(33), "a\nPhone", "\x1b[2J"]) assert.throws(() => original.add(key, label));
  const phone = original.add(key, "Desk phone");
  assert.match(phone.pairedAt, /^\d{4}-\d{2}-\d{2}T/);
  const file = `${directory}/${readdirSync(directory)[0]}`;
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert(!original.keys.privateKey.extractable);
  const restarted = await devices(directory, origin, 1);
  assert.equal(await publicKey(original.keys), await publicKey(restarted.keys));
  assert.deepEqual(restarted.list(), [{ id: phone.id, label: "Desk phone", pairedAt: phone.pairedAt }]);
  for (const other of [await devices(directory, origin, 2), await devices(directory, "https://elsewhere.test", 1)]) {
    assert.notEqual(await publicKey(original.keys), await publicKey(other.keys));
    assert.deepEqual(other.list(), []);
  }
  const duplicate = restarted.add(await publicKey(await newKeys()), "Desk phone");
  restarted.revoke(phone.id);
  assert.deepEqual((await devices(directory, origin, 1)).list().map(p => p.id), [duplicate.id]);
  restarted.revoke("all");
  assert.deepEqual((await devices(directory, origin, 1)).list(), []);
  chmodSync(file, 0o644);
  await assert.rejects(devices(directory, origin, 1), /Unsafe key file/);
  rmSync(file);
  const replacement = await devices(directory, origin, 1);
  assert.notEqual(await publicKey(original.keys), await publicKey(replacement.keys));
  assert.deepEqual(replacement.list(), []);
});
