import { randomUUID } from "node:crypto";
import { listen } from "./loopback.ts";
import { HarnessError } from "../errors.ts";
import { createServer } from "node:http";
import { Effect, Schema as S } from "effect";
import type { Tokens, Usage } from "../contracts/index.ts";
import { addUsage } from "../contracts/usage.ts";
export { emptyUsage, addUsage } from "../contracts/usage.ts";

function ordinaryInput(tokens: Tokens) {
  return tokens.inputTokens - tokens.cachedInputTokens - tokens.cacheWriteInputTokens;
}

export function reconcileCodexUsage(model: string, measured: Usage, turn: Tokens): Usage {
  // Compare disjoint billable categories so a late cache hit can never
  // replace ordinary input and lower the cumulative cost.
  const ordinary = Math.max(0, ordinaryInput(turn) - ordinaryInput(measured));
  const cachedInputTokens = Math.max(0, turn.cachedInputTokens - measured.cachedInputTokens);
  const cacheWriteInputTokens = Math.max(0, turn.cacheWriteInputTokens - measured.cacheWriteInputTokens);
  const inputTokens = ordinary + cachedInputTokens + cacheWriteInputTokens;
  const outputTokens = Math.max(0, turn.outputTokens - measured.outputTokens);
  if (!inputTokens && !outputTokens) return measured;
  // Only the unobserved tokens lack request boundaries. Use the turn's tier for them.
  return addUsage(model, measured, { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens }, turn.inputTokens);
}

const record = S.Struct({
  observedTimeUnixNano: S.String,
  attributes: S.Array(S.Struct({ key: S.String, value: S.Struct({
    intValue: S.optionalKey(S.String), stringValue: S.optionalKey(S.String),
  }) })),
});
const logs = S.Struct({ resourceLogs: S.Array(S.Struct({
  scopeLogs: S.Array(S.Struct({ logRecords: S.Array(record) })),
})) });

// 0.177.3 batches response.completed counters before the JSONL turn total.
// Keep only numeric counters. The exporter may also send unrelated sensitive logs.
export function readCounters(body: string, seen: Set<string>, onUsage: (delta: Tokens) => void) {
  for (const resource of S.decodeUnknownSync(logs)(JSON.parse(body)).resourceLogs) {
    for (const scope of resource.scopeLogs) {
      for (const log of scope.logRecords) {
        const fields = Object.fromEntries(log.attributes.map(({ key, value }) =>
          [key, value.intValue ?? value.stringValue]));
        if (fields["event.kind"] !== "response.completed" || seen.has(log.observedTimeUnixNano)) continue;
        // The SSE transport reports completion before the separate usage record.
        // Only skip the marker with no counters, never a partial usage record.
        if (fields["event.name"] === "codex.sse_event" && !Object.keys(fields).some(k => k.endsWith("_token_count"))) continue;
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

export const startMeter = Effect.fnUntraced(function*(onUsage: (delta: Tokens) => void, fail: () => void) {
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
  const host = yield* listen(server, new HarnessError());
  return { url: "http://" + host + path };
});
