import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { secret } from "./auth.ts";
import type { Conversation } from "./conversation.ts";
import { devices } from "./devices.ts";
import type { Account } from "./github.ts";
import { send } from "./local.ts";
import { open, publicKey, seal, type Channel, type Share } from "./protocol.ts";

interface Phone {
  channel: Channel;
  used: boolean;
  selected?: string;
  scheduled?: NodeJS.Timeout;
  peer?: { key: string; id: string };
  nonce?: string;
  invitation?: string;
}
interface Invitation {
  client: Socket;
  code: string;
  until: number;
  attempts: number;
  match?: { phone: Phone; key: string; pin: string };
}

export async function helper(directory: string, origin: string, account: Account, computer: string, transmit: (frame: unknown) => void) {
  const trusted = await devices(directory, origin, account.id);
  const key = await publicKey(trusted.keys);
  const shares = new Map<Socket, Share & { conversation: Conversation }>();
  const phones = new Map<string, Phone>();
  let invite: Invitation | undefined;
  let revision = 0;
  let removals = 0;

  function drop(id: string, notify = true) {
    const phone = phones.get(id);
    if (!phone) return;
    phones.delete(id);
    clearTimeout(phone.scheduled);
    if (invite?.match?.phone === phone) invite.client.destroy();
    if (notify) transmit({ id, message: null });
  }

  async function snapshot(id: string, phone: Phone) {
    if (!phone.peer) return;
    const seq = ++revision;
    const before = removals;
    const list = [...shares.values()];
    const selected = list.find(s => s.id === phone.selected);
    const message = await seal(trusted.keys, phone.peer.key, phone.channel, "computer", {
      nonce: phone.nonce, device: phone.peer.id, seq,
      shares: list.map(({ id, name, busy }) => ({ id, name, busy })),
      selected: selected?.id, conversation: selected?.conversation,
    }, phone.invitation);
    // A share may have disappeared while sealing, even from the summary list.
    if (phones.get(id) !== phone || before !== removals) return;
    transmit({ id, message });
  }
  function publish(changed?: string) {
    // One pending snapshot per phone, not one per event or per terminal. Spread
    // the relay's message budget across connected phones during a long stream.
    for (const [id, phone] of phones) {
      if (!phone.peer || phone.scheduled || (changed && changed !== phone.selected)) continue;
      phone.scheduled = setTimeout(() => {
        phone.scheduled = undefined;
        void snapshot(id, phone).catch(() => { if (phones.get(id) === phone) drop(id); });
      }, Math.max(150, phones.size * 50));
    }
  }

  async function authorize(id: string, phone: Phone, data: string) {
    if (phone.used) throw new Error();
    phone.used = true;
    const { key: sender, pair, box } = JSON.parse(data);
    if (typeof sender !== "string" || typeof pair !== "boolean") throw new Error();
    const request = pair ? invite : undefined;
    const peer = trusted.find(sender);
    if (pair) {
      if (!request || request.match || request.until <= Date.now() || ++request.attempts > 5 || peer) throw new Error();
    } else if (!peer) throw new Error();
    const { nonce, pin, selected } = await open(trusted.keys, sender, phone.channel, "phone", box, request?.code);
    if (phones.get(id) !== phone || typeof nonce !== "string" || !/^[\w-]{36}$/.test(nonce)) throw new Error();
    phone.nonce = nonce;
    if (request) {
      if (invite !== request || request.match || request.client.destroyed || request.until <= Date.now() || typeof pin !== "string" || !/^\d{8}$/.test(pin)) throw new Error();
      request.match = { phone, key: sender, pin };
      const message = await seal(trusted.keys, sender, phone.channel, "computer", { nonce, confirm: true }, request.code);
      if (invite === request && phones.get(id) === phone) transmit({ id, message });
    } else {
      if (trusted.find(sender) !== peer) throw new Error();
      if (typeof selected === "string") phone.selected = selected;
      phone.peer = peer;
      await snapshot(id, phone);
    }
  }

  function local(client: Socket, msg: any) {
    const share = shares.get(client);
    if (msg.type === "share" || msg.type === "update") {
      if ((share ? msg.type !== "update" : msg.type !== "share" || shares.size >= 16) || typeof msg.name !== "string" || typeof msg.busy !== "boolean") throw new Error();
      const id = share?.id ?? secret();
      // Keep all 16 summaries plus one conversation under 32 KiB after HPKE/base64.
      let name = msg.name.slice(0, 128);
      while (Buffer.byteLength(JSON.stringify(name)) > 380) name = name.slice(0, -1);
      if (Buffer.byteLength(JSON.stringify(msg.conversation)) > 15000) throw new Error();
      shares.set(client, { id, name, busy: msg.busy, conversation: msg.conversation });
      if (!share) {
        client.setTimeout(0);
        client.once("close", () => { shares.delete(client); removals++; publish(); });
        send(client, { type: "shared", login: account.login });
      }
      publish(share && share.name === name && share.busy === msg.busy ? id : undefined);
    } else if (msg.type === "invite") {
      if (invite) throw new Error();
      const pending: Invitation = invite = { client, code: randomBytes(16).toString("hex").toUpperCase(), until: Date.now() + 120000, attempts: 0 };
      client.setTimeout(0);
      const expiry = setTimeout(() => client.destroy(), 120000);
      client.once("close", () => {
        clearTimeout(expiry);
        if (invite !== pending) return;
        invite = undefined;
        for (const [id, phone] of phones) if (phone === pending.match?.phone) drop(id);
      });
      send(client, { type: "invitation", code: pending.code, login: account.login, computer: computer.slice(0, 8) });
    } else if (msg.type === "approve") {
      if (!invite || invite.client !== client || !invite.match || invite.until <= Date.now() || msg.pin !== invite.match.pin) throw new Error();
      const { phone, key } = invite.match;
      const route = [...phones].find(([, p]) => p === phone);
      if (!route) throw new Error();
      phone.peer = trusted.add(key, msg.label);
      phone.invitation = invite.code;
      invite = undefined;
      send(client, { type: "paired", id: phone.peer.id });
      client.end();
      void snapshot(route[0], phone).catch(() => drop(route[0]));
    } else if (msg.type === "devices") {
      client.setTimeout(120000);
      send(client, { type: "devices", login: account.login, phones: trusted.list() });
    } else if (msg.type === "revoke") {
      trusted.revoke(msg.id);
      const all = msg.id === "all";
      if (all && invite) {
        invite.client.destroy();
        invite = undefined;
      }
      for (const [id, phone] of phones) if (all || phone.peer?.id === msg.id) drop(id);
      send(client, { type: "revoked", all });
      client.end();
    } else throw new Error();
  }

  const heartbeat = setInterval(publish, 10000);
  return {
    local,
    remote({ id, event, data }: { id: string; event: string; data?: string }) {
      if (typeof id !== "string" || !/^[\w-]{43}$/.test(id)) return;
      const phone = phones.get(id);
      if (event === "connect" && !phone && phones.size < 16) {
        const channel = { account: account.id, computer, challenge: secret() };
        phones.set(id, { channel, used: false });
        transmit({ id, message: { key, challenge: channel.challenge } });
      } else if (event === "data" && phone && typeof data === "string") {
        void authorize(id, phone, data).catch(() => { if (phones.get(id) === phone) drop(id); });
      } else drop(id, event !== "close");
    },
    stop() {
      clearInterval(heartbeat);
      for (const phone of phones.values()) clearTimeout(phone.scheduled);
      phones.clear();
    },
  };
}
