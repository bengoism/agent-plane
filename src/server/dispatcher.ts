import { createHmac, randomUUID } from "node:crypto";
import { Context, Effect, Schedule } from "effect";
import { WebhookDeliveryError, type WebhookSsrfError } from "../errors.ts";

export type Notification = {
  type: "run.completed" | "run.failed" | "budget.warning" | "budget.exceeded";
  runId: string;
  status: string;
  costUsdNanos: number;
};

export const retryPolicy = Schedule.max([Schedule.exponential(100), Schedule.recurs(2)]);

export interface Target { url: URL; host: string; address: string }
type Send = (target: Target, headers: Record<string, string>, body: string) => Effect.Effect<void, WebhookDeliveryError>;

export const delivery = (send: Send) => Effect.fnUntraced(function*(target: Target, secret: string,
  event: Notification, timeoutMs = 3000) {
  const id = randomUUID();
  const body = JSON.stringify(event);
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret);
  if (!key.length) return yield* new WebhookDeliveryError();
  const attempt = Effect.suspend(() => {
    const ts = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
    return send(target, { "content-type": "application/json", "webhook-id": id,
      "webhook-timestamp": String(ts), "webhook-signature": "v1," + signature }, body);
  });
  yield* attempt.pipe(Effect.timeout(timeoutMs), Effect.mapError(() => new WebhookDeliveryError()),
    Effect.retry(retryPolicy));
});

export class WebhookDispatcher extends Context.Service<WebhookDispatcher, {
  destination: (raw: string, local?: boolean) => Effect.Effect<Target, WebhookSsrfError>;
  deliver: ReturnType<typeof delivery>;
}>()("agent-plane/WebhookDispatcher") {}
