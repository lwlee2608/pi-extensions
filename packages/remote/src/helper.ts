import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { secret } from "./auth.ts";
import type { Conversation } from "./conversation.ts";
import { devices } from "./devices.ts";
import type { Account } from "./github.ts";
import { send } from "./local.ts";
import { commandLifetime, controlLifetime, fitsResponse, open, publicKey, seal, validText, type Channel, type Command, type Grant, type Receipt, type Share } from "./protocol.ts";

interface Control extends Grant {
  device: string;
  login: string;
  epoch: string;
  timer: NodeJS.Timeout;
  seen: Set<string>;
  input?: Receipt;
  stop?: Receipt;
  response?: Receipt;
}
interface Terminal extends Share {
  client: Socket;
  conversation: Conversation;
  run: string;
  control?: Control;
}

interface Phone {
  channel: Channel;
  used: boolean;
  login?: string;
  epoch?: string;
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
  const shares = new Map<Socket, Terminal>();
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

  function endControl(client: Socket, share: Terminal) {
    if (!share.control) return;
    clearTimeout(share.control.timer);
    share.control = undefined;
    removals++;
    send(client, { type: "control" });
    publish(share.id);
  }

  function active(share: Terminal, phone: Phone) {
    const grant = share.control;
    if (!grant) return;
    if (grant.until <= Date.now()) {
      endControl(share.client, share);
      return;
    }
    if (grant.device === phone.peer?.id && grant.epoch === phone.epoch && grant.login === phone.login) return grant;
  }

  async function snapshot(id: string, phone: Phone) {
    if (!phone.peer) return;
    const seq = ++revision;
    const before = removals;
    const list = [...shares.values()];
    const selected = list.find(s => s.id === phone.selected);
    const grant = selected && active(selected, phone);
    const message = await seal(trusted.keys, phone.peer.key, phone.channel, "computer", {
      control: grant && { id: grant.id, until: grant.until, issued: Date.now(), run: selected!.run, input: grant.input, stop: grant.stop, response: grant.response },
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

  async function command(id: string, phone: Phone, data: string) {
    const peer = phone.peer!;
    const request: Command = await open(trusted.keys, peer.key, phone.channel, "phone", JSON.parse(data));
    if (phones.get(id) !== phone || trusted.find(peer.key) !== peer || !phone.selected || request.share !== phone.selected) throw new Error();
    const share = [...shares.values()].find(s => s.id === request.share);
    if (!share) return;
    const { client } = share;
    const grant = active(share, phone);
    if (!grant || grant.id !== request.grant) return publish(share.id);
    const { action, text, issued, run } = request;
    if (typeof request.id !== "string" || !/^[\w-]{36}$/.test(request.id) || !Number.isSafeInteger(issued)) throw new Error();
    if (action === "respond") {
      if (text !== undefined || typeof request.questionnaire !== "string" || !/^[\w-]{36}$/.test(request.questionnaire) || !fitsResponse(request.response)) throw new Error();
    } else if (action === "stop" ? text !== undefined : (action !== "prompt" && action !== "steer") || !validText(text)) throw new Error();
    // Consume before dispatch, across all connections. Never evict an ID while the grant lives.
    if (grant.seen.has(request.id)) return publish(share.id);
    if (grant.seen.size >= 4096) return endControl(client, share);
    grant.seen.add(request.id);
    const slot = action === "respond" ? "response" : action === "stop" ? "stop" : "input";
    const questionnaire = action === "respond" ? request.questionnaire : undefined;
    if (questionnaire && share.conversation.questionnaire && questionnaire !== share.conversation.questionnaire.id) return publish(share.id);
    // Windows share one grant. Acceptance is final until the next form opens.
    if (slot === "response" && grant.response?.status === "accepted") return publish(share.id);
    if (grant[slot]?.status === "pending") return;
    const now = Date.now();
    if (issued > now || now - issued >= commandLifetime || run !== share.run || share.busy !== (action !== "prompt")
      || (action === "respond" && request.questionnaire !== share.conversation.questionnaire?.id)) {
      grant[slot] = { id: request.id, questionnaire, status: "rejected", reason: "The request or run is stale." };
    } else {
      grant[slot] = { id: request.id, questionnaire, status: "pending" };
      send(client, { type: "command", command: request });
    }
    publish(share.id);
  }

  async function authorize(id: string, phone: Phone, data: string) {
    if (phone.peer && !phone.invitation) return command(id, phone, data);
    if (phone.used) throw new Error();
    phone.used = true;
    const { key: sender, pair, box } = JSON.parse(data);
    if (typeof sender !== "string" || typeof pair !== "boolean") throw new Error();
    const request = pair ? invite : undefined;
    const peer = trusted.find(sender);
    if (pair) {
      if (!request || request.match || request.until <= Date.now() || ++request.attempts > 5 || peer) throw new Error();
    } else if (!peer) throw new Error();
    const { nonce, pin, selected, epoch } = await open(trusted.keys, sender, phone.channel, "phone", box, request?.code);
    if (phones.get(id) !== phone || typeof nonce !== "string" || !/^[\w-]{36}$/.test(nonce)) throw new Error();
    phone.nonce = nonce;
    if (request) {
      if (invite !== request || request.match || request.client.destroyed || request.until <= Date.now() || typeof pin !== "string" || !/^\d{8}$/.test(pin)) throw new Error();
      request.match = { phone, key: sender, pin };
      const message = await seal(trusted.keys, sender, phone.channel, "computer", { nonce, confirm: true }, request.code);
      if (invite === request && phones.get(id) === phone) transmit({ id, message });
    } else {
      if (!peer || trusted.find(sender) !== peer) throw new Error();
      // Only the authenticated phone can supply this epoch. A new one
      // retires old grants even when the relay suppresses browser logout.
      if (typeof epoch === "string" && /^[\w-]{36}$/.test(epoch)) phone.epoch = epoch;
      for (const share of shares.values()) {
        if (share.control?.device === peer.id && share.control.epoch !== phone.epoch) endControl(share.client, share);
      }
      for (const [route, other] of phones) {
        if (other.peer === peer && other.epoch && other.epoch !== phone.epoch) drop(route);
      }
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
      // Keep the final receipt after close, but never carry it into another form.
      const next = msg.conversation.questionnaire?.id;
      if (next && share?.control?.response && share.control.response.questionnaire !== next) share.control.response = undefined;
      shares.set(client, { client, id, name, busy: msg.busy, conversation: msg.conversation, run: msg.run, control: share?.control });
      if (!share) {
        client.setTimeout(0);
        client.once("close", () => {
          clearTimeout(shares.get(client)?.control?.timer);
          shares.delete(client);
          removals++;
          publish();
        });
        send(client, { type: "shared", id, login: account.login });
      }
      publish(share && share.name === name && share.busy === msg.busy ? id : undefined);
    } else if (share && msg.type === "controllers") {
      const choices = [...phones.values()].filter(p => p.peer && p.login && p.epoch && p.selected === share.id);
      const list = trusted.list().flatMap(device => {
        const phone = choices.find(p => p.peer?.id === device.id);
        return phone ? [{ ...device, connection: phone.channel.challenge }] : [];
      });
      send(client, { type: "controllers", phones: list, questionnaire: msg.questionnaire });
    } else if (share && msg.type === "grant") {
      const phone = [...phones.values()].find(p => p.channel.challenge === msg.connection && p.selected === share.id);
      const device = trusted.list().find(d => d.id === phone?.peer?.id);
      if (!phone?.epoch || typeof phone.login !== "string" || !/^[\w-]{43}$/.test(phone.login) || !device) return send(client, { type: "unavailable" });
      const id = secret();
      const until = Math.min(msg.until, Date.now() + controlLifetime);
      if (!Number.isSafeInteger(until) || until <= Date.now()) throw new Error();
      clearTimeout(share.control?.timer);
      removals++;
      const timer = setTimeout(() => {
        const current = shares.get(client);
        if (current?.control?.id === id) endControl(client, current);
      }, until - Date.now());
      share.control = { id, until, timer, device: device.id, login: phone.login, epoch: phone.epoch, seen: new Set() };
      send(client, { type: "control", grant: { id, until }, device });
      publish(share.id);
    } else if (share && msg.type === "receipt") {
      const grant = share.control;
      if (!grant || grant.id !== msg.grant) return;
      const slot = grant.response?.id === msg.receipt.id ? "response" : grant.stop?.id === msg.receipt.id ? "stop" : "input";
      const pending = grant[slot];
      if (!pending || pending.id !== msg.receipt.id || pending.status === "accepted") return;
      grant[slot] = { ...msg.receipt, questionnaire: pending.questionnaire };
      publish(share.id);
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
      for (const [client, share] of shares) if (all || share.control?.device === msg.id) endControl(client, share);
      for (const [id, phone] of phones) if (all || phone.peer?.id === msg.id) drop(id);
      send(client, { type: "revoked", all });
      client.end();
    } else throw new Error();
  }

  const heartbeat = setInterval(publish, 10000);
  return {
    local,
    remote({ id, event, data, login }: { id?: string; event: string; data?: string; login?: string }) {
      if (event === "logout" && login) {
        for (const [client, share] of shares) if (share.control?.login === login) endControl(client, share);
        for (const [route, phone] of phones) if (phone.login === login) drop(route, false);
        return;
      }
      if (typeof id !== "string" || !/^[\w-]{43}$/.test(id)) return;
      const phone = phones.get(id);
      if (event === "connect" && !phone && phones.size < 16) {
        const channel = { account: account.id, computer, challenge: secret() };
        phones.set(id, { channel, login, used: false });
        transmit({ id, message: { key, challenge: channel.challenge } });
      } else if (event === "data" && phone && typeof data === "string") {
        void authorize(id, phone, data).catch(() => { if (phones.get(id) === phone) drop(id); });
      } else drop(id, event !== "close");
    },
    stop() {
      clearInterval(heartbeat);
      for (const share of shares.values()) clearTimeout(share.control?.timer);
      shares.clear();
      for (const phone of phones.values()) clearTimeout(phone.scheduled);
      phones.clear();
    },
  };
}
