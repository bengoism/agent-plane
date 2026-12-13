import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Schema as S, Scope } from "effect";
import { decode, RunContract, type EventBody, type Outcome, type Usage } from "../contracts/index.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { BudgetExceededError, HarnessError, ValidationError } from "../errors.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type RunContext } from "./harness.ts";
import { startMcpProxy } from "./mcp-proxy.ts";
import { mask, redact } from "./redact.ts";

export type QueryFactory = (input: { prompt: string; options: Options }) =>
  AsyncIterable<unknown> & { close(): void };

const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const counters = S.Struct({
  input_tokens: count, output_tokens: count,
  cache_read_input_tokens: S.optionalKey(S.NullOr(count)),
  cache_creation_input_tokens: S.optionalKey(S.NullOr(count)),
  cache_creation: S.optionalKey(S.NullOr(S.Struct({ ephemeral_1h_input_tokens: S.optionalKey(count) }))),
});
const block = S.Struct({
  type: S.String, text: S.optionalKey(S.String), thinking: S.optionalKey(S.String),
  name: S.optionalKey(S.String), id: S.optionalKey(S.String), tool_use_id: S.optionalKey(S.String),
  is_error: S.optionalKey(S.Boolean), input: S.optionalKey(S.Unknown), content: S.optionalKey(S.Unknown),
});
const modelTotals = S.Record(S.String, S.Struct({
  inputTokens: count, outputTokens: count, cacheReadInputTokens: count, cacheCreationInputTokens: count,
  cacheCreationEphemeral1hInputTokens: S.optionalKey(count), canonicalModel: S.optionalKey(S.String),
}));
const envelope = S.Struct({
  type: S.String, subtype: S.optionalKey(S.String), result: S.optionalKey(S.String),
  modelUsage: S.optionalKey(modelTotals), is_error: S.optionalKey(S.Boolean), usage: S.optionalKey(counters),
  message: S.optionalKey(S.Unknown),
});
const message = S.Struct({
  id: S.optionalKey(S.String), model: S.optionalKey(S.String), content: S.Union([S.String, S.Array(block)]), usage: S.optionalKey(counters),
});

function price(model: string, c: typeof counters.Type) {
  if (model !== "claude-sonnet-5-5" && model !== "claude-opus-5-5") throw new HarnessError();
  const cached = c.cache_read_input_tokens ?? 0, writes = c.cache_creation_input_tokens ?? 0;
  const hour = c.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  if (hour > writes) throw new HarnessError();
  const next = addUsage(model, emptyUsage(), {
    inputTokens: c.input_tokens + cached + writes, cachedInputTokens: cached,
    cacheWriteInputTokens: writes, outputTokens: c.output_tokens,
  });
  next.costUsdNanos += hour * (model === "claude-sonnet-5-5" ? 1500 : 3000);
  return next;
}

export class ClaudeSdkHarnessAdapter implements HarnessAdapter {
  readonly kind = "claude-sdk";
  private factory: QueryFactory;
  constructor(factory: QueryFactory = query) { this.factory = factory; }

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, model, harness, mcpServers, budget, prompt } = yield* decode(RunContract, ctx.config);
    if (harness !== this.kind || !["claude-opus-5-5", "claude-sonnet-5-5"].includes(model)) {
      return yield* new ValidationError({ message: "Invalid request" });
    }
    const start = performance.now(), factory = this.factory;
    const secrets = [...ctx.secrets ?? [], ctx.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "",
      ...mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])];
    let seq = 0, warned = false, lastText = "";
    let usage = emptyUsage();
    const send = (body: EventBody) => {
      const safe = Object.fromEntries(Object.entries(body).map(([k, v]) =>
        [k, typeof v === "string" && !["type", "state", "outcome", "harness", "model"].includes(k)
          ? mask(v, secrets) : v])) as EventBody;
      emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...safe });
    };
    const calls = new Map<string, string>();
    const requests = new Map<string, Usage>();
    function meter(next: Usage, id?: string) {
      // Assistant frames can share a message ID. The result is a turn total.
      if (id) {
        const previous = requests.get(id) ?? emptyUsage();
        requests.set(id, { ...next });
        for (const k of Object.keys(next) as (keyof Usage)[]) next[k] += usage[k] - previous[k];
      }
      for (const k of Object.keys(next) as (keyof Usage)[]) {
        if (!Number.isSafeInteger(next[k]) || next[k] < usage[k]) throw new HarnessError();
      }
      if (usage.costUsdNanos !== next.costUsdNanos) send({ type: "usage", usage: next });
      usage = next;
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      return costUsdNanos / 1e9 >= budget.maxUsd;
    }
    const preview = (v: unknown) => JSON.stringify(redact(v, secrets))?.slice(0, 4096);
    function observe(raw: unknown) {
      ctx.trace?.(redact(raw, secrets));
      const e = S.decodeUnknownSync(envelope)(raw);
      if (e.type === "result") {
        // SDK result.usage covers the main loop only. modelUsage also includes
        // subagents, compaction and other auxiliary calls, split by model.
        const models = Object.entries(e.modelUsage ?? {});
        if (models.length) {
          const total = emptyUsage();
          for (const [name, u] of models) {
            const part = price(u.canonicalModel ?? name, {
              input_tokens: u.inputTokens, output_tokens: u.outputTokens,
              cache_read_input_tokens: u.cacheReadInputTokens, cache_creation_input_tokens: u.cacheCreationInputTokens,
              cache_creation: { ephemeral_1h_input_tokens: u.cacheCreationEphemeral1hInputTokens ?? 0 },
            });
            for (const k of Object.keys(total) as (keyof Usage)[]) total[k] += part[k];
          }
          if (meter(total)) throw new BudgetExceededError();
        } else if (e.usage && meter(price(model, e.usage))) throw new BudgetExceededError();
        if (e.subtype === "error_max_budget_usd") throw new BudgetExceededError();
        if (e.subtype !== "success" || e.is_error || (!models.length && !e.usage)) throw new HarnessError();
        if (e.result && lastText !== e.result) send({ type: "text", text: e.result });
        return true;
      }
      if (e.type !== "assistant" && e.type !== "user") return false;
      const msg = S.decodeUnknownSync(message)(e.message);
      if (msg.usage && msg.id && meter(price(msg.model ?? model, msg.usage), msg.id)) throw new BudgetExceededError();
      if (typeof msg.content === "string") return false;
      for (const b of msg.content) {
        if (b.type === "thinking" && b.thinking) send({ type: "thought", text: b.thinking });
        if (e.type === "assistant" && b.type === "text" && b.text) send({ type: "text", text: lastText = b.text });
        if (b.type === "tool_use" && b.id && b.name) {
          calls.set(b.id, b.name);
          send({ type: "tool.started", callId: b.id, tool: b.name, payload: preview(b.input) });
          if (["Agent", "Task"].includes(b.name)) send({ type: "subagent.started", callId: b.id, tool: b.name });
        }
        if (b.type === "tool_result" && b.tool_use_id) {
          const callId = b.tool_use_id, tool = calls.get(callId);
          if (!tool) continue;
          calls.delete(callId);
          send({ type: "tool.completed", callId, tool, ok: !b.is_error, payload: preview(b.content) });
          if (["Agent", "Task"].includes(tool)) send({ type: "subagent.completed", callId, tool });
        }
      }
      return false;
    }

    send({ type: "run.started", harness, model });
    const work = Effect.scoped(Effect.gen(function*() {
      const home = yield* Effect.acquireRelease(Effect.tryPromise({
        try: () => mkdtemp(join(tmpdir(), "plane-claude-")), catch: () => new HarnessError(),
      }), path => Effect.promise(() => rm(path, { recursive: true, force: true, maxRetries: 3 })));
      const proxies = yield* Scope.fork(yield* Effect.scope);
      const servers: NonNullable<Options["mcpServers"]> = Object.create(null);
      for (const spec of mcpServers) {
        const { url } = yield* startMcpProxy(spec, send).pipe(Scope.provide(proxies));
        secrets.push(url);
        servers[spec.name] = { type: "http", url };
      }
      const abortController = new AbortController();
      const options: Options = {
        cwd: home, model, abortController, maxBudgetUsd: budget.maxUsd, persistSession: false,
        env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
          NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, ANTHROPIC_API_KEY: ctx.apiKey ?? process.env.ANTHROPIC_API_KEY,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        tools: ["Agent"], allowedTools: ["Agent", ...mcpServers.map(s => "mcp__" + s.name)],
        permissionMode: "dontAsk", settingSources: [], strictMcpConfig: true, mcpServers: servers,
        mcpServersDelivery: "initialize",
      };
      const { iterator } = yield* Effect.acquireRelease(
        Effect.try({ try: () => {
          const stream = factory({ options, prompt });
          return { stream, iterator: stream[Symbol.asyncIterator]() };
        }, catch: () => new HarnessError() }),
        ({ stream, iterator }) => Effect.gen(function*() {
          yield* Scope.close(proxies, Exit.void);
          abortController.abort();
          stream.close();
          if (iterator.return) yield* Effect.tryPromise(() => iterator.return!()).pipe(
            Effect.timeout(5000), Effect.ignore);
        }));
      while (true) {
        const step = yield* Effect.tryPromise({ try: () => iterator.next(), catch: () => new HarnessError() });
        if (step.done) return yield* new HarnessError();
        if (yield* Effect.try({ try: () => observe(step.value),
          catch: e => e instanceof BudgetExceededError ? e : new HarnessError() })) return;
      }
    }));
    const outcome: Outcome = yield* withDeadline(work, ctx).pipe(
      Effect.as("completed" as const),
      Effect.catchTags({
        RunCancelledError: () => Effect.succeed("cancelled" as const),
        RunTimeoutError: () => Effect.succeed("timeout" as const),
        BudgetExceededError: () => Effect.succeed("budget.exceeded" as const),
      }),
      Effect.catch(() => Effect.succeed("failed" as const)));
    if (outcome === "failed") send({ type: "error", message: "Claude SDK failed" });
    if (outcome === "budget.exceeded") send({ type: "budget.exceeded",
      costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    send({ ...summary, type: "run.completed" });
    return summary;
  });
}

export const ClaudeSdkHarnessLayer = (factory?: QueryFactory) =>
  Layer.succeed(Harness, new ClaudeSdkHarnessAdapter(factory));
