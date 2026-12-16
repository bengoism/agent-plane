import { Effect } from "effect";
import { CryptoError } from "../errors.ts";

type Field = "webhook_secret" | "provider_keys" | "continuation";
const encoder = new TextEncoder();
const wrap = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: () => new CryptoError() });

export const encryptionKey = (raw: string) => wrap(async () => {
  const hex = /^[0-9a-f]{64}$/i.test(raw);
  const bytes = Buffer.from(raw, hex ? "hex" : "base64");
  if (bytes.length !== 32 || (!hex && bytes.toString("base64") !== raw)) throw new CryptoError();
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
});

function params(projectId: string, field: Field, iv: Uint8Array<ArrayBuffer>) {
  return { name: "AES-GCM", iv, additionalData: encoder.encode(projectId + ":" + field) };
}

export const seal = (key: CryptoKey, projectId: string, field: Field, value: string) => wrap(async () => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(params(projectId, field, iv), key, encoder.encode(value));
  return Buffer.concat([Buffer.of(1), iv, new Uint8Array(data)]);
});

export const open = (key: CryptoKey, projectId: string, field: Field, value: Uint8Array) => wrap(async () => {
  if (value.length < 29 || value[0] !== 1) throw new CryptoError();
  const data = await crypto.subtle.decrypt(params(projectId, field, Uint8Array.from(value.subarray(1, 13))),
    key, Uint8Array.from(value.subarray(13)));
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
});

export const randomSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
export const newCredentials = () => ({
  apiKey: "ap_live_" + randomSecret().toString("hex"),
  webhookSecret: "whsec_" + randomSecret().toString("base64"),
});
