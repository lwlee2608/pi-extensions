import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
const text = new TextEncoder();
const encode = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data)));
const decode = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
export const publicKey = async (keys: CryptoKeyPair) => encode(await suite.kem.serializePublicKey(keys.publicKey));

export const maxHelperFrame = 4096;

export interface Box { enc: string; ct: string }
export interface Channel { account: number; computer: string; challenge: string }
export interface Share { id: string; name: string; busy: boolean }
export interface Grant { id: string; until: number }
export interface Command {
  id: string;
  share: string;
  grant: string;
  issued: number;
  run: string;
  action: "prompt" | "steer" | "stop" | "respond";
  text?: string;
  questionnaire?: string;
  response?: unknown;
}
export interface Receipt { id: string; questionnaire?: string; status: "pending" | "started" | "stopped" | "accepted" | "rejected" | "uncertain"; reason?: string }

export function fitsResponse(response: unknown) {
  return !!response && typeof response === "object" && text.encode(JSON.stringify(response)).length <= 1000;
}

export const commandLifetime = 25000;
export const controlLifetime = 12 * 60 * 60 * 1000;
export function validText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value)
    && text.encode(JSON.stringify(value)).length <= 1000;
}

// RFC 9180 AuthPSK for enrollment, Auth with the pinned peer for subsequent use.
// The invitation is 128 random bits rendered as 32 ASCII hex digits, never sent.
function params(channel: Channel, direction: "phone" | "computer", invitation?: string) {
  const info = text.encode(JSON.stringify(["pi-remote/v1", direction, channel.account, channel.computer, channel.challenge]));
  if (invitation === undefined) return { info };
  if (!/^[A-F0-9]{32}$/.test(invitation)) throw new Error("Invalid invitation");
  return { info, psk: { id: text.encode("pi-remote/pair"), key: text.encode(invitation) } };
}

async function peer(key: string) {
  const raw = decode(key);
  if (raw.length !== 65 || raw[0] !== 4 || encode(raw.buffer) !== key) throw new Error("Invalid key");
  return suite.kem.deserializePublicKey(raw);
}

export async function seal(senderKey: CryptoKeyPair, to: string, channel: Channel, from: "phone" | "computer", body: unknown, invitation?: string): Promise<Box> {
  const { enc, ct } = await suite.seal({ senderKey, recipientPublicKey: await peer(to), ...params(channel, from, invitation) }, text.encode(JSON.stringify(body)));
  return { enc: encode(enc), ct: encode(ct) };
}

export async function open(recipientKey: CryptoKeyPair, sender: string, channel: Channel, from: "phone" | "computer", box: Box, invitation?: string) {
  const plaintext = await suite.open({ recipientKey, senderPublicKey: await peer(sender), enc: decode(box.enc), ...params(channel, from, invitation) }, decode(box.ct));
  return JSON.parse(new TextDecoder().decode(plaintext));
}
