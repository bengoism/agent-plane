import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { Effect, Fiber } from "effect";
import type { RunConfig, NormalizedRunEvent } from "../src/contracts/index.ts";
import { ClaudeSdkHarnessLayer, type QueryFactory } from "../src/runner/claude-sdk-adapter.ts";
import { runHarness } from "../src/runner/harness.ts";
import { extraCA } from "./fixture.ts";

const token = crypto.randomUUID();
const config: RunConfig = {
  runId: "test", harness: "claude-sdk", model: "claude-opus-5-5", containerProfile: "minimal",
  prompt: "hello", budget: { maxUsd: 1, softWarnUsd: 0.0001, timeoutMs: 5000 },
  mcpServers: [{ name: "books", url: "https://example.test/mcp", bearerToken: token }],
};
const usage = { input_tokens: 10, output_tokens: 3 };
const assistant = { type: "assistant", message: { id: "msg", usage, content: [
  { type: "thinking", thinking: "think " + token }, { type: "tool_use", id: "one", name: "Agent", input: { token } },
] } };
const result = { type: "result", subtype: "success", usage, result: "done", modelUsage: {
  "claude-opus-5-5": { inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
  "claude-sonnet-5-5": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3,
    cacheCreationEphemeral1hInputTokens: 1 },
} };

test("SDK bills repeated assistant IDs once and includes mixed-model subagents, cache reads and hourly writes", async () => {
  const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
  const apiKey = crypto.randomUUID();
  let closed = false, home = "", url = "";
  const query: QueryFactory = ({ options }) => {
    home = options.cwd!;
    url = (options.mcpServers!.books as { url: string }).url;
    assert.equal(options.maxBudgetUsd, 1);
    assert.deepEqual(options.tools, ["Agent"]);
    assert.deepEqual(options.allowedTools, ["Agent", "mcp__books"]);
    assert.equal(options.permissionMode, "dontAsk");
    assert(options.env?.ANTHROPIC_API_KEY === apiKey);
    assert(!JSON.stringify(options).includes(token));
    return {
      async *[Symbol.asyncIterator]() {
        yield assistant;
        yield { ...assistant, message: { ...assistant.message, content: [{ type: "text", text: "done" }] } };
        yield { type: "assistant", message: { id: "side", model: "claude-sonnet-5-5",
          usage: { input_tokens: 1, output_tokens: 1 }, content: [] } };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one",
          content: [{ type: "image", data: "hidden" }] }] } };
        yield { ...result, result: apiKey };
      },
      close() { closed = options.abortController!.signal.aborted; },
    };
  };
  const summary = await Effect.runPromise(runHarness({ config, apiKey, trace: v => trace.push(v) }, e => events.push(e))
    .pipe(Effect.provide(ClaudeSdkHarnessLayer(query))));
  assert.equal(summary.outcome, "completed");
  assert.deepEqual(summary.usage, { inputTokens: 16, outputTokens: 4, cachedInputTokens: 2,
    cacheWriteInputTokens: 3, costUsdNanos: 121200 });
  assert.equal(events.filter(e => e.type === "budget.warning").length, 1);
  for (const type of ["thought", "text", "tool.started", "tool.completed", "subagent.started", "subagent.completed",
    "usage", "run.completed"]) assert(events.some(e => e.type === type));
  assert(!JSON.stringify([trace, events]).includes(token));
  assert(!JSON.stringify([trace, events]).includes(apiKey));
  assert.doesNotMatch(JSON.stringify([trace, events]), /hidden/);
  assert.match(url, /^http:\/\/127\.0\.0\.1:/);
  assert(closed && !existsSync(home));
  await assert.rejects(fetch(url));
});

for (const mode of ["interrupt", "signal", "timeout", "budget", "failure"] as const) {
  test("SDK revokes MCP before abort and removes the home on " + mode, async () => {
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: NormalizedRunEvent[] = [];
    let closed = false, home = "", revoked: Promise<void> | undefined;
    const factory: QueryFactory = ({ options }) => {
      home = options.cwd!;
      const url = (options.mcpServers!.books as { url: string }).url;
      const wait = Promise.withResolvers<void>();
      options.abortController!.signal.addEventListener("abort", () => {
        revoked = assert.rejects(fetch(url));
        wait.resolve();
      });
      return {
        async *[Symbol.asyncIterator]() {
          started.resolve();
          if (mode === "failure") throw new Error(token);
          if (mode === "budget") yield assistant;
          await wait.promise;
        },
        close() { closed = true; },
      };
    };
    const budget = { ...config.budget, maxUsd: mode === "budget" ? 0.0001 : 1, timeoutMs: mode === "timeout" ? 250 : 5000 };
    const fiber = Effect.runFork(runHarness({ config: { ...config, budget }, signal: controller.signal }, e => events.push(e))
      .pipe(Effect.provide(ClaudeSdkHarnessLayer(factory))));
    await started.promise;
    if (mode === "interrupt") await Effect.runPromise(Fiber.interrupt(fiber));
    else {
      if (mode === "signal") controller.abort();
      const summary = await Effect.runPromise(Fiber.join(fiber));
      assert.equal(summary.outcome, { signal: "cancelled", timeout: "timeout", budget: "budget.exceeded", failure: "failed" }[mode]);
      assert.equal(events.at(-1)?.type, "run.completed");
      if (mode === "budget") assert(events.some(e => e.type === "budget.exceeded"));
      if (mode === "failure") assert(events.some(e => e.type === "error"));
    }
    assert(!JSON.stringify(events).includes(token));
    assert(revoked && closed && !existsSync(home));
    await revoked;
  });
}

test("SDK pre-approves shell tools in a disposable workspace and masks the proxy", async t => {
  const extra = await extraCA(t);
  const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
  let home = "", cwd = "", url = "";
  const factory: QueryFactory = ({ options }) => {
    const tools = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent"];
    assert.deepEqual(options.tools, tools);
    assert.deepEqual(options.allowedTools, [...tools, "mcp__books"]);
    assert.equal(options.permissionMode, "dontAsk");
    assert.equal(options.env?.RUNNER_SECRET, undefined);
    home = options.env!.CLAUDE_CONFIG_DIR!;
    const bundle = home + "/ca-bundle.pem";
    assert.equal(options.env?.NODE_EXTRA_CA_CERTS, extra);
    assert.equal(options.env?.SSL_CERT_FILE, bundle);
    assert.equal(options.env?.CURL_CA_BUNDLE, bundle);
    assert.equal(options.env?.REQUESTS_CA_BUNDLE, bundle);
    assert(existsSync(bundle));
    cwd = options.cwd!;
    assert.equal(home, options.env?.HOME);
    assert.notEqual(home, cwd);
    for (const dir of [home, cwd]) assert.equal(statSync(dir).mode & 0o777, 0o700);
    writeFileSync(cwd + "/result", "ok");
    url = (options.mcpServers!.books as { url: string }).url;
    return {
      async *[Symbol.asyncIterator]() { yield { ...result, result: url + " " + token }; },
      close() {},
    };
  };
  const summary = await Effect.runPromise(runHarness({ config: { ...config, allowShell: true },
    trace: v => trace.push(v) }, e => events.push(e)).pipe(Effect.provide(ClaudeSdkHarnessLayer(factory))));
  assert.equal(summary.outcome, "completed");
  assert(!existsSync(home) && !existsSync(cwd));
  assert(!JSON.stringify([trace, events]).includes(url) && !JSON.stringify([trace, events]).includes(token));
  await assert.rejects(fetch(url));
});

async function replay(frames: unknown[], maxUsd = 1, model = config.model) {
  const events: NormalizedRunEvent[] = [];
  const query: QueryFactory = () => ({
    async *[Symbol.asyncIterator]() { yield* frames; },
    close() {},
  });
  const budget = { ...config.budget, maxUsd };
  const summary = await Effect.runPromise(runHarness({ config: { ...config, model, budget, mcpServers: [] } },
    e => events.push(e)).pipe(Effect.provide(ClaudeSdkHarnessLayer(query))));
  return { summary, events };
}

const child = { type: "assistant", parent_tool_use_id: "one", message: {
  id: "child", model: "claude-haiku-4-5-20251001", role: "assistant",
  usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 3,
    cache_creation: { ephemeral_1h_input_tokens: 1, ephemeral_5m_input_tokens: 2 } },
  content: [{ type: "thinking", thinking: "internal plan" }, { type: "text", text: "internal answer" },
    { type: "tool_use", id: "two", name: "Read", input: { file_path: "notes.txt" } }],
} };
const answer = { type: "assistant", parent_tool_use_id: null, message: {
  id: "answer", model: "claude-opus-5-5-20260401", usage: { input_tokens: 2, output_tokens: 1 },
  content: [{ type: "text", text: "done" }],
} };

test("SDK isolates subagent text, tracks nested tools and reconciles task and compaction usage per model", async () => {
  const task = { type: "system", task_id: "task", run_id: "run", tool_use_id: "one" };
  const progress = { total_tokens: 14, tool_uses: 1, duration_ms: 1000 };
  const { summary, events } = await replay([
    { type: "system", subtype: "init" },
    { ...assistant, parent_tool_use_id: null },
    { ...task, subtype: "task_started", description: "Read notes", subagent_type: "general-purpose" },
    { type: "user", parent_tool_use_id: "one", message: { role: "user", content: "Read notes" } },
    { type: "stream_event", parent_tool_use_id: "one", event: { type: "message_start" } },
    child,
    { type: "tool_progress", parent_tool_use_id: "one", tool_use_id: "two", tool_name: "Read" },
    { ...task, subtype: "task_progress", description: "Reading notes", usage: progress, last_tool_name: "Read" },
    { type: "user", parent_tool_use_id: "one", message: { content: [
      { type: "tool_result", tool_use_id: "two", content: "notes", is_error: null }] } },
    { ...task, subtype: "task_notification", usage: progress, status: "completed", summary: "Read notes" },
    { type: "user", parent_tool_use_id: null, message: { content: [
      { type: "tool_result", tool_use_id: "one", content: "report" }] } },
    { type: "system", subtype: "compact_boundary" },
    answer,
    { ...result, usage: { input_tokens: 12, output_tokens: 4 }, modelUsage: {
      "claude-opus-5-5": { inputTokens: 11, outputTokens: 4, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 },
      "claude-haiku-4-5": { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 3 },
      "claude-sonnet-5-5-20260401": { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    } },
  ]);
  assert.equal(summary.outcome, "completed");
  assert.deepEqual(events.flatMap(e => e.type === "text" ? [e.text] : []), ["done"]);
  assert.doesNotMatch(JSON.stringify(events), /internal/);
  assert.deepEqual(events.flatMap(e => "callId" in e ? [[e.type, e.callId, e.tool]] : []), [
    ["tool.started", "one", "Agent"], ["subagent.started", "one", "Agent"], ["tool.started", "two", "Read"],
    ["tool.completed", "two", "Read"], ["tool.completed", "one", "Agent"], ["subagent.completed", "one", "Agent"],
  ]);
  assert.deepEqual(events.flatMap(e => e.type === "usage" ? [e.usage.costUsdNanos] : []),
    [100000, 119900, 147900, 162300]);
  assert.deepEqual(summary.usage, { inputTokens: 28, cachedInputTokens: 6, cacheWriteInputTokens: 3,
    outputTokens: 7, costUsdNanos: 162300 });
});

test("SDK late subagent text leaves the main answer intact and main-only usage retains same-model children", async () => {
  const late = { ...child, message: { ...child.message, model: null, usage,
    content: [{ type: "text", text: "late" }] } };
  const { summary, events } = await replay([answer, late, late,
    { ...child, message: { usage: null, content: [{ type: "compaction", content: null }] } },
    { type: "result", subtype: "success", result: "done", usage },
  ]);
  assert.equal(summary.outcome, "completed");
  assert.deepEqual(events.flatMap(e => e.type === "text" ? [e.text] : []), ["done"]);
  assert.equal(summary.usage.costUsdNanos, 200000);
});

test("SDK attributes missing child models once across repeated IDs and final model totals", async () => {
  const part = result.modelUsage["claude-opus-5-5"];
  const final = { ...result, modelUsage: { "claude-opus-5-5": part, "claude-haiku-4-5": part } };
  const unknown = { ...child, message: { ...child.message, model: null, usage, content: [] } };
  const known = { ...unknown, message: { ...unknown.message, model: "claude-haiku-4-5" } };
  for (const frames of [[unknown], [unknown, known], [known, unknown]]) {
    const { summary } = await replay([assistant, ...frames, final], 0.000215);
    assert.equal(summary.outcome, "completed");
    assert.equal(summary.usage.inputTokens, 20);
    assert.equal(summary.usage.outputTokens, 6);
    assert.equal(summary.usage.costUsdNanos, frames[0] === known ? 125000 : 200000);
  }
});

test("SDK retains streamed output when a lower result total adds a cache read", async () => {
  const part = { inputTokens: 9, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 0 };
  const final = { ...result, modelUsage: { "claude-opus-5-5": part } };
  const { summary } = await replay([assistant, final]);
  assert.equal(summary.outcome, "completed");
  assert.deepEqual(summary.usage, { inputTokens: 11, cachedInputTokens: 1, cacheWriteInputTokens: 0,
    outputTokens: 3, costUsdNanos: 100200 });
  assert.equal((await replay([assistant, final], 0.0001002)).summary.outcome, "budget.exceeded");
});

test("SDK stops at the subagent budget before the next frame and at the reconciled alias total", async () => {
  const live = await replay([assistant, child, answer, result], 0.0001199);
  assert.equal(live.summary.outcome, "budget.exceeded");
  assert.equal(live.summary.usage.costUsdNanos, 119900);
  assert(!live.events.some(e => e.type === "text" || ("callId" in e && e.callId === "two")));
  const part = result.modelUsage["claude-opus-5-5"];
  const final = await replay([assistant, { ...result, modelUsage: {
    "claude-opus-5-5": part, alias: { ...part, canonicalModel: "claude-opus-5-5-20260401" },
  } }], 0.0002);
  assert.equal(final.summary.outcome, "budget.exceeded");
  assert.equal(final.summary.usage.costUsdNanos, 200000);
  assert(final.events.some(e => e.type === "budget.exceeded"));
  assert(!final.events.some(e => e.type === "text"));
});

test("SDK rejects unknown models, invalid counters and helper models as the run model", async () => {
  const part = result.modelUsage["claude-opus-5-5"];
  for (const frame of [
    { ...child, message: { ...child.message, model: "claude-haiku-4-5-extra" } },
    { ...child, message: { ...child.message, usage: { ...usage, input_tokens: -1 } } },
    { ...result, usage: { ...usage, output_tokens: 0.5 } },
    { ...result, modelUsage: { unknown: part } },
    { ...result, modelUsage: { "claude-haiku-4-5-20260231": part } },
    { ...result, modelUsage: { "claude-opus-5-5": { ...part, outputTokens: -1 } } },
    { ...result, modelUsage: { "claude-opus-5-5": { ...part, cacheCreationEphemeral1hInputTokens: 1 } } },
    { ...result, modelUsage: { "claude-opus-5-5": { ...part, inputTokens: Number.MAX_SAFE_INTEGER } } },
  ]) assert.equal((await replay([answer, frame, result])).summary.outcome, "failed");
  for (const model of ["claude-haiku-4-5", "claude-opus-5-5-20260401"]) {
    await assert.rejects(replay([result], 1, model), { _tag: "ValidationError" });
  }
});
