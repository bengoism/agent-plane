import { Effect } from "effect";
import { CryptoError } from "../errors.ts";

type Field = "webhook_secret" | "provider_keys" | "continuation";
const encoder = new TextEncoder();
const wrap = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: () => new CryptoError() });

// The empty ID is reserved for a single legacy key (v1 writes).
export interface Keyring {
  readonly primary: string;
  readonly keys: ReadonlyMap<string, CryptoKey>;
}

const kidPattern = /^[a-zA-Z0-9._-]{1,64}$/;

export const encryptionKey = (raw: string) => wrap(async (): Promise<Keyring> => {
  const entries = raw.split(",");
  if (entries.length > 8) throw new CryptoError();
  const keys = new Map<string, CryptoKey>();
  for (const entry of entries) {
    const index = entry.indexOf(":");
    const kid = index < 0 ? "" : entry.slice(0, index);
    if ((index < 0 ? entries.length !== 1 : !kidPattern.test(kid)) || keys.has(kid)) throw new CryptoError();
    const encoded = entry.slice(index + 1);
    const hex = /^[0-9a-f]{64}$/i.test(encoded);
    const bytes = Buffer.from(encoded, hex ? "hex" : "base64");
    if (bytes.length !== 32 || (!hex && bytes.toString("base64") !== encoded)) throw new CryptoError();
    keys.set(kid, await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]));
  }
  return { primary: keys.keys().next().value!, keys };
});

function params(projectId: string, field: Field, iv: Uint8Array<ArrayBuffer>, kid: string) {
  const aad = projectId + ":" + field + (kid ? ":" + kid : "");
  return { name: "AES-GCM", iv, additionalData: encoder.encode(aad) };
}

async function encrypt(ring: Keyring, projectId: string, field: Field, value: Uint8Array<ArrayBuffer>) {
  const kid = ring.primary;
  const header = kid ? Buffer.concat([Buffer.of(2, kid.length), encoder.encode(kid)]) : Buffer.of(1);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(params(projectId, field, iv, kid), ring.keys.get(kid)!, value);
  return Buffer.concat([header, iv, new Uint8Array(data)]);
}

async function decrypt(ring: Keyring, projectId: string, field: Field, value: Uint8Array) {
  let offset = 1, kid = "";
  if (value[0] === 2) {
    offset = 2 + (value[1] ?? 0);
    // IDs are ASCII. Reject invalid bytes, including a leading UTF-8 BOM.
    kid = Buffer.from(value.subarray(2, offset)).toString("latin1");
    if (!kidPattern.test(kid)) throw new CryptoError();
  } else if (value[0] !== 1) throw new CryptoError();
  if (value.length < offset + 12 + 16) throw new CryptoError();
  const algorithm = params(projectId, field, Uint8Array.from(value.subarray(offset, offset + 12)), kid);
  const ciphertext = Uint8Array.from(value.subarray(offset + 12));
  if (kid) {
    const key = ring.keys.get(kid);
    if (!key) throw new CryptoError();
    return { kid, data: await crypto.subtle.decrypt(algorithm, key, ciphertext) };
  }
  // Only legacy envelopes lack an authenticated key ID.
  for (const key of ring.keys.values()) {
    try {
      return { kid, data: await crypto.subtle.decrypt(algorithm, key, ciphertext) };
    } catch { continue; }
  }
  throw new CryptoError();
}

export const seal = (ring: Keyring, projectId: string, field: Field, value: string) =>
  wrap(() => encrypt(ring, projectId, field, encoder.encode(value)));

export const open = (ring: Keyring, projectId: string, field: Field, value: Uint8Array) => wrap(async () => {
  const { data } = await decrypt(ring, projectId, field, value);
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
});

// Called inside the database transaction. Authenticate even apparently current
// fields before reporting that it is safe to retire a key.
export async function reencrypt(ring: Keyring, projectId: string, field: Field, value: Uint8Array) {
  const { kid, data } = await decrypt(ring, projectId, field, value);
  return kid === ring.primary ? undefined : encrypt(ring, projectId, field, new Uint8Array(data));
}

export const randomSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
export const newCredentials = () => ({
  apiKey: "ap_live_" + randomSecret().toString("hex"),
  webhookSecret: "whsec_" + randomSecret().toString("base64"),
});
