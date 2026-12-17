import { batch } from "./fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { priceUsdNanos } from "../src/contracts/pricing.ts";
import { addUsage, emptyUsage, readCounters, reconcileCodexUsage } from "../src/runner/meter.ts";

const astra = "gpt-6.3-astra";
const base = { inputTokens: 272000, cachedInputTokens: 1, cacheWriteInputTokens: 1, outputTokens: 2 };

test("regular, read, write and output rates at the inclusive Astra boundary and above", () => {
  assert.equal(priceUsdNanos(astra, base), 271998 * 8000 + 400 + 10000 + 80000);
  assert.equal(priceUsdNanos(astra, { ...base, inputTokens: 272001 }), 271999 * 16000 + 800 + 20000 + 120000);
  assert.equal(priceUsdNanos("claude-opus-5-5", base), 271998 * 4000 + 200 + 5000 + 40000);
  assert.equal(priceUsdNanos(astra, {
    inputTokens: 25801, cachedInputTokens: 24448, cacheWriteInputTokens: 0, outputTokens: 76,
  }), 23643200);
});

test("unknown rates, overlapping cache, overflow and invalid counts fail closed", () => {
  assert.throws(() => priceUsdNanos("unknown", base));
  for (const inputTokens of [-1, 1, NaN, 10.1, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => priceUsdNanos(astra, { ...base, inputTokens }));
  }
});


test("0.177.3 telemetry uses per-request tiers, skips startup probe and deduplicates retries", () => {
  const seen = new Set<string>();
  let usage = emptyUsage();
  for (const body of [batch(2, "0"), batch(200000), batch(200000), batch(272001, "2")]) {
    readCounters(body, seen, delta => { usage = addUsage(astra, usage, delta); });
  }
  assert.equal(usage.inputTokens, 472001);
  assert.equal(usage.costUsdNanos, 200000 * 8000 + 272001 * 16000);
});

test("missing cache tokens fit inside added input even when OTLP saw more total input", () => {
  const measured = addUsage(astra, emptyUsage(), {
    inputTokens: 100, cachedInputTokens: 90, cacheWriteInputTokens: 10, outputTokens: 2,
  });
  const result = reconcileCodexUsage(astra, measured, {
    inputTokens: 95, cachedInputTokens: 70, cacheWriteInputTokens: 25, outputTokens: 1,
  });
  assert.deepEqual(result, {
    inputTokens: 115, cachedInputTokens: 90, cacheWriteInputTokens: 25, outputTokens: 2,
    costUsdNanos: measured.costUsdNanos + 15 * 10000,
  });
});

test("SSE completion markers leave the matching usage record available for budget checks", () => {
  const seen = new Set<string>();
  const marker = (extra: Record<string, string>) => JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{
    observedTimeUnixNano: "1",
    attributes: Object.entries({ "event.name": "codex.sse_event", "event.kind": "response.completed", ...extra })
      .map(([key, stringValue]) => ({ key, value: { stringValue } })),
  }] }] }] });
  let usage = emptyUsage();
  const read = (body: string) => readCounters(body, seen, delta => { usage = addUsage(astra, usage, delta); });
  read(marker({}));
  assert.throws(() => read(marker({ input_token_count: "100" })));
  read(batch(100));
  assert.equal(usage.inputTokens, 100);
});

test("managed Gemini 4 rates include reads in input and bill thoughts as output", () => {
  for (const [model, rate] of [["hydrogen", 1500], ["neon", 3000], ["carbon", 4000]] as const) {
    const tokens = { inputTokens: 10194, cachedInputTokens: 2932, cacheWriteInputTokens: 0, outputTokens: 48 + 80 };
    assert.equal(priceUsdNanos("gemini-4-" + model, tokens), rate * (7262 + 5 * 128) + 2932 * rate / 20);
  }
});
