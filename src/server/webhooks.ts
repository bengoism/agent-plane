import { createHmac, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import { Context, Effect, Layer, Schedule } from "effect";
import { WebhookDeliveryError, WebhookSsrfError } from "../errors.ts";

const blocked = new BlockList();
for (const range of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [addr, bits] = range.split("/");
  blocked.addSubnet(addr!, Number(bits), addr!.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(ip: string) {
  // IPv6 global unicast only. Reject mapped, translation and tunnel prefixes.
  if (isIP(ip) === 6) return /^[23][\da-f]{3}:/i.test(ip) && !blocked.check(ip, "ipv6");
  return isIP(ip) === 4 && !blocked.check(ip);
}

export const destination = Effect.fnUntraced(function*(raw: string, allowLocal = false,
  resolve: (host: string) => Promise<string[]> = async (host: string) => (await lookup(host, { all: true })).map(r => r.address)) {
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.hash || !(url.protocol === "https:" ||
      (allowLocal && url.protocol === "http:"))) return yield* new WebhookSsrfError();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : yield* Effect.tryPromise({
    try: () => resolve(host), catch: () => new WebhookSsrfError(),
  });
  if (!addresses.length || !addresses.every(ip => publicAddress(ip) ||
      (allowLocal && (ip === "127.0.0.1" || ip === "::1")))) return yield* new WebhookSsrfError();
  return { url, host, address: addresses[0]! };
});

export type Notification = {
  type: "run.completed" | "run.failed" | "budget.warning" | "budget.exceeded";
  runId: string;
  status: string;
  costUsdNanos: number;
};

export const retryPolicy = Schedule.max([Schedule.exponential(100), Schedule.recurs(2)]);

type Target = Effect.Success<ReturnType<typeof destination>>;
export const deliver = Effect.fnUntraced(function*(target: Target, secret: string,
  event: Notification, timeoutMs = 3000) {
  const id = randomUUID();
  const body = JSON.stringify(event);
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret);
  if (!key.length) return yield* new WebhookDeliveryError();
  const { url, host, address } = target;
  const attempt = Effect.callback<void, WebhookDeliveryError>((resume, signal) => {
    const ts = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
    const failed = Effect.fail(new WebhookDeliveryError());
    try {
      // Connect to the checked IP, keeping the original HTTP/TLS identity. Never follow redirects.
      const req = (url.protocol === "https:" ? https : http).request({
        hostname: address, port: url.port || undefined, path: url.pathname + url.search,
        servername: isIP(host) ? "" : host, method: "POST", agent: false,
        signal,
        headers: {
          host: url.host, "content-type": "application/json", "webhook-id": id,
          "webhook-timestamp": ts, "webhook-signature": "v1," + signature,
        },
      }, res => {
        resume(Math.floor((res.statusCode ?? 0) / 100) === 2 ? Effect.void : failed);
        res.destroy();
      });
      req.on("error", () => resume(failed));
      req.end(body);
      return Effect.sync(() => { req.destroy(); });
    } catch {
      resume(failed);
    }
  });
  yield* attempt.pipe(Effect.timeout(timeoutMs), Effect.mapError(() => new WebhookDeliveryError()),
    Effect.retry(retryPolicy));
});

export class WebhookDispatcher extends Context.Service<WebhookDispatcher, {
  destination: typeof destination;
  deliver: typeof deliver;
}>()("agent-plane/WebhookDispatcher") {
  static readonly layer = Layer.succeed(WebhookDispatcher, { destination, deliver });
}
