import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { decode, type EventBody } from "../src/contracts/index.ts";
import { agyModels, priceUsdNanos } from "../src/contracts/pricing.ts";
import { create } from "../src/server/config.ts";
import { agyParser } from "../src/runner/agy-jsonl.ts";

const model = "gemini-4-hydrogen-low";
const usage = { input_tokens: 60, output_tokens: 25, thinking_tokens: 20, cache_read_tokens: 150, total_tokens: 85 };
const snapshot = { inputTokens: 210, outputTokens: 25, cachedInputTokens: 150, cacheWriteInputTokens: 0,
  costUsdNanos: 60 * 1500 + 25 * 7500 + 150 * 75 };

function stream() {
  const events: EventBody[] = [], traces: unknown[] = [];
  const secret = "private-" + crypto.randomUUID();
  const parse = agyParser(model, e => events.push(e), [secret], ["demo"], e => traces.push(e));
  const step = (step_index: number, patch: object) => parse(JSON.stringify({
    event: "step_update", step_update: { conversation_id: "main", state: "DONE", step_type: "agent_response", step_index, ...patch },
  }));
  const result = (patch: object) => parse(JSON.stringify({ event: "result", result: { status: "SUCCESS", usage, ...patch } }));
  parse(JSON.stringify({ event: "init", conversation_id: "main", init: { model, tools: [], extra: true } }));
  return { events, traces, secret, step, result, parse };
}

test("agy counts cache separately, thinking once and cumulative results only once", () => {
  const { step, events, result, secret, traces } = stream();
  step(0, { step_type: "user_input", text_delta: "ignored" });
  step(1, { state: "ACTIVE", text_delta: "answer " + secret.slice(0, 10) });
  step(1, { text_delta: secret.slice(10), usage });
  step(1, { usage });
  assert.equal(result({ response: "answer " + secret }), "completed");
  assert.deepEqual(events.slice(1), [{ type: "text", text: "answer [redacted]" }, { type: "usage", usage: snapshot }]);
  assert(!JSON.stringify(traces).includes(secret.slice(10)));
});

test("agy reconciles missing steps, preserves thread scope, tool errors and masked payloads", () => {
  const { step, events, secret, result } = stream();
  const spawn = { step_type: "subagent", tool_name: "invoke_subagent",
    subagent_info: { subagents: [{ type_name: "research", role: "Read " + secret, conversation_id: "child" }] } };
  step(1, { ...spawn, state: "ACTIVE" });
  step(1, { ...spawn, state: "ACTIVE" });
  step(0, { conversation_id: "child", step_type: "thought", text_delta: "thinking" });
  step(1, { conversation_id: "child", text_delta: "child reply", usage });
  const tool = { conversation_id: "child", step_type: "tool", tool_name: "mcp_demo_ping" };
  step(2, { ...tool, state: "ACTIVE", tool_info: { parameters: { authorization: "private" } } });
  step(2, { ...tool, state: "ERROR", duration_seconds: 0.1239, tool_info: { error: { message: secret } } });
  step(1, { ...spawn, duration_seconds: 2 });
  step(2, { step_type: "tool", tool_name: "run_command", tool_info: { output: "OK" } });
  step(3, { usage });
  result({ response: "main", usage: { ...usage, input_tokens: 70, total_tokens: 95 } });
  const calls = events.filter(e => e.type !== "usage");
  const agent = calls[1];
  assert(agent?.type === "subagent.started" && agent.description === "Read [redacted]" && agent.subagentType === "research");
  assert.deepEqual(calls.slice(2, 6).map(e => "parentCallId" in e && e.parentCallId), Array(4).fill(agent.callId));
  assert.equal(calls[2]?.type, "thought");
  assert(calls[4]?.type === "tool.started" && calls[4].server === "demo" && calls[4].tool === "ping");
  assert(calls[5]?.type === "tool.completed" && !calls[5].ok && calls[5].durationMs === 124);
  assert(calls[6]?.type === "subagent.completed" && calls[6].ok && calls[6].durationMs === 2000);
  assert.deepEqual(calls[6].usage, snapshot);
  assert(calls[7]?.type === "tool.started" && calls[8]?.type === "tool.completed" && calls[8].ok);
  assert.deepEqual(events.filter(e => e.type === "usage").map(e => e.usage.costUsdNanos),
    [snapshot.costUsdNanos, snapshot.costUsdNanos * 2]);
  assert.deepEqual(events.at(-1), { type: "text", text: "main" });
  assert(!JSON.stringify(events).includes(secret) && !JSON.stringify(events).includes("private"));
});

test("agy rejects unverifiable, regressing and duplicate results", () => {
  for (const bad of [undefined, {}, { ...usage, input_tokens: -1 }, { ...usage, thinking_tokens: 26 },
    { ...usage, total_tokens: 86 }, { ...usage, cache_read_tokens: Number.MAX_SAFE_INTEGER }]) {
    assert.throws(() => stream().result({ usage: bad }));
  }
  const { result, step } = stream();
  step(1, { usage });
  assert.throws(() => result({ usage: { ...usage, cache_read_tokens: 149 } }));
  const other = stream();
  other.result({});
  assert.throws(() => other.result({}));
});

test("only exact priced Gemini effort IDs are accepted and only for agy", () => {
  const valid = (harness: string, model: string) => Effect.runSync(Effect.isSuccess(decode(create, {
    harness, model, prompt: "test", budget: { maxUsd: 1, softWarnUsd: 0.5, timeoutMs: 1000 },
  })));
  assert.equal(agyModels.length, 11);
  for (const id of agyModels) {
    assert(valid("agy", id));
    for (const other of ["codex", "claude-sdk", "anthropic-managed"]) assert(!valid(other, id));
    const rate = id.includes("hydrogen") ? 1500 : id.includes("neon") ? 3000 : 4000;
    assert.equal(priceUsdNanos(id, { ...snapshot, inputTokens: 500150 }), rate * (500000 + 25 * 5) + 150 * rate / 20);
  }
  for (const id of ["gemini-4-carbon-xhigh", "gemini-4-argon-low", "gemini-4-neon", "gemini-4-hydrogen-max"]) {
    assert(!valid("agy", id));
    if (id !== "gemini-4-neon") assert.throws(() => priceUsdNanos(id, snapshot));
  }
  for (const id of ["claude-opus-5-5", "gpt-6.3-astra"]) assert(!valid("agy", id));
  assert.throws(() => priceUsdNanos(model, { ...snapshot, cacheWriteInputTokens: 1 }));
});

test("joined text cannot reconstruct a secret split across steps or the final response", () => {
  for (const split of [true, false]) {
    const { step, events, secret, result } = stream();
    step(1, { text_delta: "start " + secret.slice(0, 8), usage });
    if (split) step(2, { text_delta: secret.slice(8) });
    result({ response: "start " + secret + " end" });
    assert.equal(events.map(e => e.type === "text" ? e.text : "").join(""), "start [redacted] end");
    assert(!JSON.stringify(events).includes(secret.slice(0, 8)));
  }
});

test("reported child usage arrives before the invocation summary and is charged only once", () => {
  const { step, events, result } = stream();
  const spawn = { step_type: "subagent", subagent_info: { subagents: [{ conversation_id: "child" }] } };
  step(1, { ...spawn, state: "ACTIVE" });
  step(0, { conversation_id: "child", usage });
  assert.deepEqual(events.at(-1), { type: "usage", usage: snapshot });
  step(1, { ...spawn, usage });
  result({});
  assert.equal(events.filter(e => e.type === "usage").length, 1);
});

test("lazy MCP calls retain their server and tool identity without exposing arguments", () => {
  const { step, events, secret } = stream();
  const parameters = { ServerName: "demo", ToolName: "ping", Arguments: { value: secret } };
  step(1, { step_type: "tool", tool_name: "call_mcp_tool", tool_info: { parameters, output: "pong" } });
  assert.deepEqual(events.slice(1).map(e => "payload" in e && [e.server, e.tool, e.payload]), [
    ["demo", "ping", '{"value":"[redacted]"}'], ["demo", "ping", '"pong"'],
  ]);
});
