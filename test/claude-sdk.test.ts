import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Effect, Fiber } from "effect";
import type { RunConfig, NormalizedRunEvent } from "../src/contracts/index.ts";
import { ClaudeSdkHarnessLayer, type QueryFactory } from "../src/runner/claude-sdk-adapter.ts";
import { runHarness } from "../src/runner/harness.ts";

const token = crypto.randomUUID();
const config: RunConfig = {
  runId: "test", harness: "claude-sdk", model: "claude-opus-5-5", containerProfile: "light-mcp",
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
