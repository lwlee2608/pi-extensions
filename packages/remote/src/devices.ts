import { generateKeyPairSync } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { challenge, secret } from "./auth.ts";
import { validLabel } from "./local.ts";

interface RecordFile {
  privateKey: JsonWebKey;
  phones: { key: string; id: string; label?: string; pairedAt?: string }[];
}

// Only the socket owner writes this file. Store the key and approvals together so
// a replacement computer key can never inherit the previous key's approvals.
export async function devices(directory: string, origin: string, account: number) {
  const file = join(directory, `${challenge(origin)}-${account}.json`);
  function save(record: RecordFile) {
    const tmp = `${file}.${secret()}`;
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, file);
    return record;
  }
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    save({ privateKey: privateKey.export({ format: "jwk" }), phones: [] });
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error("Unsafe key file");
  let record: RecordFile = JSON.parse(readFileSync(file, "utf8"));
  const { kty, crv, x, y } = record.privateKey;
  const alg = { name: "ECDH", namedCurve: "P-256" };
  const keys = {
    privateKey: await crypto.subtle.importKey("jwk", record.privateKey, alg, false, ["deriveBits"]),
    publicKey: await crypto.subtle.importKey("jwk", { kty, crv, x, y }, alg, true, []),
  };
  return {
    keys,
    list: () => record.phones.map(({ id, label, pairedAt }) => ({ id, label, pairedAt })),
    find: (key: string) => record.phones.find(p => p.key === key),
    add(key: string, label: string) {
      if (record.phones.length >= 16 || this.find(key)) throw new Error("Cannot pair phone");
      if (!validLabel(label)) throw new Error("Invalid label");
      const phone = { key, id: secret().slice(0, 12), label: label.trim(), pairedAt: new Date().toISOString() };
      record = save({ ...record, phones: [...record.phones, phone] });
      return phone;
    },
    revoke(id: string) {
      const phones = id === "all" ? [] : record.phones.filter(p => p.id !== id);
      if (id !== "all" && phones.length === record.phones.length) throw new Error("Unknown phone");
      record = save({ ...record, phones });
    },
  };
}
