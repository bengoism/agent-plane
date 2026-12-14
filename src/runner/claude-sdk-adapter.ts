import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { Effect, Exit, Layer, Schema as S, Scope } from "effect";
import { decode, RunContract, type EventBody, type Outcome, type Usage } from "../contracts/index.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { BudgetExceededError, HarnessError, ValidationError } from "../errors.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type RunContext } from "./harness.ts";
import { startMcpProxy } from "./mcp-proxy.ts";
import { turnDirectories } from "./workspace.ts";
import { mask, redact } from "./redact.ts";

export type QueryFactory = (input: { prompt: string; options: Options }) =>
  AsyncIterable<unknown> & { close(): void };

const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const counters = S.Struct({
  input_tokens: count, output_tokens: count,
  cache_read_input_tokens: S.optionalKey(S.NullOr(count)),
  cache_creation_input_tokens: S.optionalKey(S.NullOr(count)),
  cache_creation: S.optionalKey(S.NullOr(S.Struct({
    ephemeral_1h_input_tokens: S.optionalKey(count), ephemeral_5m_input_tokens: S.optionalKey(count),
  }))),
});
const optionalString = S.optionalKey(S.NullOr(S.String));
const block = S.Struct({
  type: S.String, text: optionalString, thinking: optionalString,
  name: optionalString, id: optionalString, tool_use_id: optionalString,
  is_error: S.optionalKey(S.NullOr(S.Boolean)), input: S.optionalKey(S.Unknown), content: S.optionalKey(S.Unknown),
});
const modelTotals = S.Record(S.String, S.Struct({
  inputTokens: count, outputTokens: count, cacheReadInputTokens: count, cacheCreationInputTokens: count,
  cacheCreationEphemeral1hInputTokens: S.optionalKey(count), cacheCreationEphemeral5mInputTokens: S.optionalKey(count),
  canonicalModel: S.optionalKey(S.String),
}));
const envelope = S.Struct({ type: S.String });
const resultFrame = S.Struct({
  subtype: S.String, result: S.optionalKey(S.String), is_error: S.optionalKey(S.Boolean),
  modelUsage: S.optionalKey(modelTotals), usage: S.optionalKey(counters),
});
const messageFrame = S.Struct({
  parent_tool_use_id: optionalString,
  message: S.Struct({
    id: S.optionalKey(S.String), model: optionalString,
    content: S.Union([S.String, S.Array(block)]), usage: S.optionalKey(S.NullOr(counters)),
  }),
});

const hourPremium = { "claude-opus-5-5": 3000, "claude-sonnet-5-5": 1500, "claude-haiku-4-5": 750 };
type Model = keyof typeof hourPremium;

function billingModel(name: string): Model {
  const base = name.replace(/-(20\d{2})(\d{2})(\d{2})$/, (_, year, month, day) => {
    const date = year + "-" + month + "-" + day;
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) throw new HarnessError();
    return "";
  });
  if (!Object.hasOwn(hourPremium, base)) throw new HarnessError();
  return base as Model;
}

// Keep uncached input separate until pricing. Hourly writes are a subset of all writes.
const zero = { input: 0, read: 0, writes: 0, hour: 0, output: 0 };
type Counts = typeof zero;
const categories = Object.keys(zero) as (keyof Counts)[];
type Totals = Map<Model | undefined, Counts>;
type RequestUsage = { model: Model | undefined; counts: Counts; subagent: boolean };

function counts(c: typeof counters.Type): Counts {
  const writes = c.cache_creation_input_tokens ?? 0, hour = c.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  if (hour + (c.cache_creation?.ephemeral_5m_input_tokens ?? 0) > writes) throw new HarnessError();
  return { input: c.input_tokens, read: c.cache_read_input_tokens ?? 0, writes, hour, output: c.output_tokens };
}

function accumulate(totals: Totals, model: Model | undefined, next: Counts, previous = zero) {
  const sum = totals.get(model) ?? { ...zero };
  for (const k of categories) {
    if (next[k] < previous[k]) throw new HarnessError();
    sum[k] += next[k] - previous[k];
  }
  totals.set(model, sum);
}

function reconcile(streamed: Totals, e: typeof resultFrame.Type, mainModel: Model, requests: Iterable<RequestUsage>) {
  const models = Object.entries(e.modelUsage ?? {});
  const reported: Totals = new Map();
  const main = e.usage && counts(e.usage);
  for (const [name, u] of models) {
    accumulate(reported, billingModel(u.canonicalModel ?? name), counts({
      input_tokens: u.inputTokens, output_tokens: u.outputTokens,
      cache_read_input_tokens: u.cacheReadInputTokens, cache_creation_input_tokens: u.cacheCreationInputTokens,
      cache_creation: { ephemeral_1h_input_tokens: u.cacheCreationEphemeral1hInputTokens ?? 0,
        ephemeral_5m_input_tokens: u.cacheCreationEphemeral5mInputTokens ?? 0 },
    }));
  }
  // Only modelUsage includes subagents. Add them back for the main-loop fallback.
  if (!models.length && main) {
    accumulate(reported, mainModel, main);
    for (const req of requests) {
      if (req.subagent && req.model) accumulate(reported, req.model, req.counts);
    }
  }
  // Sum aliases before comparing. A late cache hit must not erase ordinary input.
  const unassigned = models.length ? streamed.get(undefined) : undefined;
  for (const [name, total] of reported) {
    const seen = streamed.get(name) ?? zero;
    for (const k of categories) {
      total[k] = Math.max(total[k], seen[k]);
      // New model totals can explain previously unattributed child tokens.
      if (unassigned) unassigned[k] = Math.max(0, unassigned[k] - (total[k] - seen[k]));
    }
    streamed.set(name, total);
  }
  return reported.size > 0;
}

function price(totals: Totals, fallback: Model) {
  let usage = emptyUsage();
  for (const [name, c] of totals) {
    const model = name ?? fallback;
    usage = addUsage(model, usage, {
      inputTokens: c.input + c.read + c.writes, cachedInputTokens: c.read,
      cacheWriteInputTokens: c.writes, outputTokens: c.output,
    });
    usage.costUsdNanos += c.hour * hourPremium[model];
  }
  return usage;
}

export class ClaudeSdkHarnessAdapter implements HarnessAdapter {
  readonly kind = "claude-sdk";
  private factory: QueryFactory;
  constructor(factory: QueryFactory = query) { this.factory = factory; }

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, model, harness, mcpServers, budget, prompt, allowShell = false } = yield* decode(RunContract, ctx.config);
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
    const mainModel = billingModel(model);
    const requests = new Map<string, RequestUsage>();
    const streamed: Totals = new Map();
    function meter() {
      const next = price(streamed, mainModel);
      // A child without a model is provisionally priced at the main rate.
      // Resolving it to a cheaper model must not roll back a published snapshot.
      next.costUsdNanos = Math.max(usage.costUsdNanos, next.costUsdNanos);
      const keys = Object.keys(next) as (keyof Usage)[];
      for (const k of keys) {
        if (!Number.isSafeInteger(next[k]) || next[k] < usage[k]) throw new HarnessError();
      }
      if (keys.some(k => next[k] !== usage[k])) send({ type: "usage", usage: next });
      usage = next;
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      if (costUsdNanos / 1e9 >= budget.maxUsd) throw new BudgetExceededError();
    }
    const preview = (v: unknown) => JSON.stringify(redact(v, secrets))?.slice(0, 4096);
    function observe(raw: unknown) {
      ctx.trace?.(redact(raw, secrets));
      const { type } = S.decodeUnknownSync(envelope)(raw);
      if (type === "result") {
        const e = S.decodeUnknownSync(resultFrame)(raw);
        const hasUsage = reconcile(streamed, e, mainModel, requests.values());
        meter();
        if (e.subtype === "error_max_budget_usd") throw new BudgetExceededError();
        if (e.subtype !== "success" || e.is_error || !hasUsage) throw new HarnessError();
        if (e.result && lastText !== e.result) send({ type: "text", text: e.result });
        return true;
      }
      if (type !== "assistant" && type !== "user") return false;
      const { message: msg, parent_tool_use_id } = S.decodeUnknownSync(messageFrame)(raw);
      const subagent = parent_tool_use_id != null;
      if (type === "assistant" && msg.usage) {
        if (!msg.id) throw new HarnessError();
        const previous = requests.get(msg.id);
        const fallback = previous?.model ?? (subagent ? undefined : mainModel);
        const name = msg.model == null ? fallback : billingModel(msg.model);
        const next = counts(msg.usage);
        if (previous && (previous.subagent !== subagent || (previous.model && previous.model !== name))) {
          throw new HarnessError();
        }
        if (previous && previous.model !== name) {
          const unassigned = streamed.get(undefined)!;
          for (const k of categories) unassigned[k] -= previous.counts[k];
          accumulate(streamed, name, previous.counts);
        }
        accumulate(streamed, name, next, previous?.counts);
        requests.set(msg.id, { model: name, counts: next, subagent });
        meter();
      }
      if (typeof msg.content === "string") return false;
      for (const b of msg.content) {
        if (type === "assistant" && !subagent) {
          if (b.type === "thinking" && b.thinking) send({ type: "thought", text: b.thinking });
          if (b.type === "text" && b.text) send({ type: "text", text: lastText = b.text });
        }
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
      const { home, cwd, env } = yield* turnDirectories(allowShell);
      const tools = allowShell ? ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent"] : ["Agent"];
      const proxies = yield* Scope.fork(yield* Effect.scope);
      const servers: NonNullable<Options["mcpServers"]> = Object.create(null);
      for (const spec of mcpServers) {
        const { url } = yield* startMcpProxy(spec, send).pipe(Scope.provide(proxies));
        secrets.push(url);
        servers[spec.name] = { type: "http", url };
      }
      const abortController = new AbortController();
      const options: Options = {
        cwd, model, abortController, maxBudgetUsd: budget.maxUsd, persistSession: false,
        env: { ...env, PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
          NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, ANTHROPIC_API_KEY: ctx.apiKey ?? process.env.ANTHROPIC_API_KEY,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        tools, allowedTools: [...tools, ...mcpServers.map(s => "mcp__" + s.name)],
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
