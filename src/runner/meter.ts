import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";
import type { Tokens, Usage } from "../contracts/index.ts";
import { priceUsdNanos } from "../contracts/pricing.ts";

export function emptyUsage(): Usage {
  return { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, costUsdNanos: 0 };
}

export function addUsage(model: string, previous: Usage, delta: Tokens): Usage {
  const amount = priceUsdNanos(model, delta);
  const next = {
    inputTokens: previous.inputTokens + delta.inputTokens,
    cachedInputTokens: previous.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteInputTokens: previous.cacheWriteInputTokens + delta.cacheWriteInputTokens,
    outputTokens: previous.outputTokens + delta.outputTokens,
    costUsdNanos: previous.costUsdNanos + amount,
  };
  if (!Number.isSafeInteger(next.costUsdNanos)) throw new Error("Cost overflow");
  return next;
}

const record = z.object({
  observedTimeUnixNano: z.string(),
  attributes: z.array(z.object({ key: z.string(), value: z.object({
    intValue: z.string().optional(), stringValue: z.string().optional(),
  }) })),
});
const logs = z.object({ resourceLogs: z.array(z.object({
  scopeLogs: z.array(z.object({ logRecords: z.array(record) })),
})) });

// 0.177.3 batches response.completed counters before the JSONL turn total.
// Keep only numeric counters. The exporter may also send unrelated sensitive logs.
export function readCounters(body: string, seen: Set<string>, onUsage: (delta: Tokens) => void) {
  for (const resource of logs.parse(JSON.parse(body)).resourceLogs) {
    for (const scope of resource.scopeLogs) {
      for (const log of scope.logRecords) {
        const fields = Object.fromEntries(log.attributes.map(({ key, value }) =>
          [key, value.intValue ?? value.stringValue]));
        if (fields["event.kind"] !== "response.completed" || seen.has(log.observedTimeUnixNano)) continue;
        const delta = {
          inputTokens: Number(fields.input_token_count),
          cachedInputTokens: Number(fields.cached_token_count),
          cacheWriteInputTokens: Number(fields.cache_write_token_count ?? 0),
          outputTokens: Number(fields.output_token_count),
        };
        // CLI startup probe (2 in, 0 out) is excluded from turn.completed.
        if (delta.inputTokens === 2 && delta.outputTokens === 0 && !delta.cachedInputTokens && !delta.cacheWriteInputTokens) continue;
        onUsage(delta);
        seen.add(log.observedTimeUnixNano);
      }
    }
  }
}

export async function startMeter(onUsage: (delta: Tokens) => void, fail: () => void) {
  const path = "/" + randomUUID();
  const seen = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== path || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 8_000_000) throw new Error("Oversized log batch");
      }
      readCounters(body, seen, onUsage);
      res.setHeader("content-type", "application/json").end("{}");
    } catch {
      res.writeHead(400).end();
      fail();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return {
    url: "http://127.0.0.1:" + address.port + path,
    close() {
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
