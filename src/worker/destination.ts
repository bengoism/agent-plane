import { Effect, Layer, Schema as S } from "effect";
import { delivery, WebhookDispatcher } from "../server/dispatcher.ts";
import type { Bindings } from "./container-harness.ts";
import { WebhookDeliveryError, WebhookSsrfError } from "../errors.ts";

const dns = S.Struct({
  Status: S.Int,
  Answer: S.optionalKey(S.Array(S.Struct({ type: S.Int, data: S.String }))),
});

// Reject any non-public DNS answer at configuration and run start.
function publicIp(value: string) {
  if (value.includes(":")) {
    const host = URL.parse("https://[" + value + "]")?.hostname;
    return !!host && /^\[[23][\da-f]{3}:/i.test(host) &&
      !/^\[(?:2001:(?:[\da-f]{1,2}|1[\da-f]{2}|db8|):|2002:|3fff:)/i.test(host);
  }
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) return false;
  const parts = value.split(".").map(Number);
  if (parts.some(n => n > 255)) return false;
  const [a, b, c, d] = parts as [number, number, number, number];
  return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 100 && b >= 64 && b < 128) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b < 32) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113) && !(a === 168 && b === 63 && c === 129 && d === 16);
}

export const workerDestination = (raw: string, resolve = fetch) => Effect.tryPromise({
  try: async signal => {
    const url = new URL(raw);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.username || url.password || url.hash ||
        !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/.test(host) || /\.(localhost|internal|local)$/.test(host)) {
      throw new WebhookSsrfError();
    }
    const addresses = (await Promise.all([1, 28].map(async type => {
      const response = await resolve("https://cloudflare-dns.com/dns-query?name=" + host + "&type=" + type,
        { signal, redirect: "manual", headers: { accept: "application/dns-json" } });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new WebhookSsrfError();
      }
      const result = S.decodeUnknownSync(dns)(await response.json());
      if (result.Status !== 0) throw new WebhookSsrfError();
      return result.Answer?.filter(a => a.type === type).map(a => a.data) ?? [];
    }))).flat();
    if (!addresses.length || !addresses.every(publicIp)) throw new WebhookSsrfError();
    return { url, host, address: addresses[0]! };
  },
  catch: () => new WebhookSsrfError(),
}).pipe(Effect.timeout(5000), Effect.mapError(() => new WebhookSsrfError()));

// Worker fetch would resolve the name again. Delegate the pinned TLS connection
// to the same Node transport used locally, without delegating the signing key.
export function workerWebhooks(env: Pick<Bindings, "RUNNER" | "RUNNER_SECRET">) {
  const send = delivery(({ url, address }, headers, body) => Effect.tryPromise({
    try: async signal => {
      const relay = env.RUNNER.getByName("webhook-delivery");
      const response = await relay.fetch(new Request("https://runner/internal/webhook", {
        method: "POST", signal, headers: { authorization: "Bearer " + env.RUNNER_SECRET, "content-type": "application/json" },
        body: JSON.stringify({ url: url.href, address, headers, body }),
      }));
      await response.body?.cancel();
      if (!response.ok) throw new WebhookDeliveryError();
    },
    catch: () => new WebhookDeliveryError(),
  }));
  return Layer.succeed(WebhookDispatcher, {
    destination: raw => workerDestination(raw),
    // Allow time for cold start. The relay limits each outbound request to 3s.
    deliver: (target, secret, event) => send(target, secret, event, 40000),
  });
}
