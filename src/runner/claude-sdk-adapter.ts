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
const isAsyncLaunch = S.is(S.Struct({ status: S.Literal("async_launched"), agentId: S.optionalKey(S.String) }));
const isAgentResult = S.is(S.Struct({
  status: S.Literal("completed"), usage: counters, resolvedModel: S.String,
  modelsUsed: S.optionalKey(S.Array(S.String)),
}));
const isTaskNotification = S.is(S.Struct({
  subtype: S.Literal("task_notification"), tool_use_id: optionalString, task_id: optionalString,
  status: S.Literals(["completed", "failed", "stopped"]),
}));
const isAgentInput = S.is(S.Struct({
  description: S.optionalKey(S.Unknown), subagent_type: S.optionalKey(S.Unknown),
}));
const decodeErrorBody = S.decodeUnknownOption(S.fromJsonString(S.Struct({
  error: S.Struct({ message: S.String }),
})));
const messageFrame = S.Struct({
  is_api_error_message: S.optionalKey(S.NullOr(S.Boolean)),
  api_error_status: S.optionalKey(S.NullOr(count)),
  parent_tool_use_id: optionalString, tool_use_result: S.optionalKey(S.Unknown),
  message: S.Struct({
    id: S.optionalKey(S.String), model: optionalString,
    content: S.Union([S.String, S.Array(block)]), usage: S.optionalKey(S.NullOr(counters)),
  }),
});

// PostgreSQL text and JSONB reject NULs and unpaired surrogates.
const clipped = (text: string, limit: number) => text.slice(0, limit).toWellFormed().replaceAll("\0", "\ufffd");

function providerError(e: typeof messageFrame.Type, secrets: string[]) {
  const { content } = e.message;
  const text = typeof content === "string" ? content : content.find(b => b.type === "text" && b.text)?.text ?? "";
  const status = e.api_error_status ?? /^API Error:\s*(\d{3})\b/i.exec(text)?.[1];
  const prefix = "API Error" + (status ? ": " + status : "");
  let detail = text.replace(/^API Error:\s*(?:\d{3}\b)?\s*/i, "").trim();
  // SDK diagnostics may include a JSON response. Keep only the provider's message.
  if (detail.startsWith("{")) {
    const body = decodeErrorBody(detail);
    detail = body._tag === "Some" ? body.value.error.message : "";
  }
  const line = mask(detail, secrets).split(/[\r\n\u2028\u2029]/, 1)[0]!.trim();
  return clipped(prefix + (line ? (status ? " " : ": ") + line : ""), 300);
}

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
type RequestUsage = { model: Model | undefined; counts: Counts; parentCallId: string | undefined };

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
    const total = counts({
      input_tokens: u.inputTokens, output_tokens: u.outputTokens,
      cache_read_input_tokens: u.cacheReadInputTokens, cache_creation_input_tokens: u.cacheCreationInputTokens,
      cache_creation: { ephemeral_1h_input_tokens: u.cacheCreationEphemeral1hInputTokens ?? 0,
        ephemeral_5m_input_tokens: u.cacheCreationEphemeral5mInputTokens ?? 0 },
    });
    const model = u.canonicalModel ?? name;
    if (model === "<synthetic>" && categories.every(k => total[k] === 0)) continue;
    accumulate(reported, billingModel(model), total);
  }
  // Only modelUsage includes subagents. Add them back for the main-loop fallback.
  const hasModels = reported.size > 0;
  if (!hasModels && main) {
    accumulate(reported, mainModel, main);
    for (const req of requests) {
      if (req.parentCallId !== undefined && req.model) accumulate(reported, req.model, req.counts);
    }
  }
  // Sum aliases before comparing. A late cache hit must not erase ordinary input.
  const unassigned = hasModels ? streamed.get(undefined) : undefined;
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
    let apiError: string | undefined;
    type Call = { tool: string; start: number; parentCallId?: string };
    const calls = new Map<string, Call>(), background = new Map<string, Call>();
    const taskCalls = new Map<string, string>();
    let latestResult: typeof resultFrame.Type | undefined;
    let awaitingResult = true;
    const mainModel = billingModel(model);
    const requests = new Map<string, RequestUsage>();
    const streamed: Totals = new Map();
    // Read the latest snapshot per request without feeding thread costs back into the run.
    function threadUsage(callId: string, result?: unknown) {
      const totals: Totals = new Map();
      for (const request of requests.values()) {
        if (request.parentCallId === callId) accumulate(totals, request.model, request.counts);
      }
      // A foreground result can finalize the last block's partial token counts.
      // Only a single-model total can be attributed without guessing the rates.
      if (isAgentResult(result) && (result.modelsUsed?.length ?? 1) === 1 && totals.size <= 1) {
        try {
          const model = billingModel(result.resolvedModel);
          const final = counts(result.usage);
          const seen = totals.get(model) ?? totals.get(undefined) ?? zero;
          if ((!totals.size || totals.has(model) || totals.has(undefined)) && categories.every(k => final[k] >= seen[k])) {
            return price(new Map([[model, final]]), mainModel);
          }
        } catch {
          // Optional tool metadata must never change run metering or its outcome.
        }
      }
      return totals.size ? price(totals, mainModel) : undefined;
    }
    function meter(result = latestResult) {
      // A result may arrive while tasks are still streaming. Reconcile a copy
      // so later request deltas cannot also count tokens in the snapshot.
      const totals = result ? structuredClone(streamed) : streamed;
      const hasUsage = result && reconcile(totals, result, mainModel, requests.values());
      const next = price(totals, mainModel);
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
      return hasUsage;
    }
    const preview = (v: unknown) => JSON.stringify(redact(v, secrets))?.slice(0, 4096);
    const label = (v: unknown) => typeof v === "string" ? clipped(mask(v, secrets), 200) : undefined;
    function observe(raw: unknown) {
      ctx.trace?.(redact(raw, secrets));
      const { type } = S.decodeUnknownSync(envelope)(raw);
      if (type === "system" && isTaskNotification(raw)) {
        const callId = raw.tool_use_id ?? (raw.task_id && taskCalls.get(raw.task_id));
        if (!callId) return false;
        const call = background.get(callId);
        if (call) {
          background.delete(callId);
          send({ type: "subagent.completed", callId, tool: call.tool, parentCallId: call.parentCallId,
            ok: raw.status === "completed", durationMs: Math.round(performance.now() - call.start),
            usage: threadUsage(callId) });
        }
        return false;
      }
      if (type === "result") {
        const e = S.decodeUnknownSync(resultFrame)(raw);
        const hasUsage = meter(e);
        if (e.subtype === "error_max_budget_usd") throw new BudgetExceededError();
        if (e.subtype !== "success" || e.is_error || !hasUsage) throw new HarnessError();
        if (e.result && lastText !== e.result) send({ type: "text", text: lastText = e.result });
        latestResult = e;
        awaitingResult = false;
        return background.size === 0;
      }
      if (type !== "assistant" && type !== "user") return false;
      const e = S.decodeUnknownSync(messageFrame)(raw);
      const msg = e.message, parentCallId = e.parent_tool_use_id ?? undefined;
      const scope = parentCallId === undefined ? {} : { parentCallId };
      const synthetic = msg.model === "<synthetic>";
      const apiFailure = e.is_api_error_message || (synthetic && e.api_error_status != null);
      if (type === "assistant") {
        if (parentCallId === undefined && (!synthetic || apiFailure)) awaitingResult = true;
        if (apiFailure) apiError = providerError(e, secrets);
        else if (!synthetic && parentCallId === undefined) apiError = undefined;
        if (synthetic) {
          const tokens = msg.usage && counts(msg.usage);
          if (!tokens || categories.every(k => tokens[k] === 0)) return false;
        }
      }
      if (type === "assistant" && msg.usage) {
        if (!msg.id) throw new HarnessError();
        const previous = requests.get(msg.id);
        const fallback = previous?.model ?? (parentCallId !== undefined ? undefined : mainModel);
        const name = msg.model == null ? fallback : billingModel(msg.model);
        const next = counts(msg.usage);
        if (previous && (previous.parentCallId !== parentCallId || (previous.model && previous.model !== name))) {
          throw new HarnessError();
        }
        if (previous && previous.model !== name) {
          const unassigned = streamed.get(undefined)!;
          for (const k of categories) unassigned[k] -= previous.counts[k];
          accumulate(streamed, name, previous.counts);
        }
        accumulate(streamed, name, next, previous?.counts);
        requests.set(msg.id, { model: name, counts: next, parentCallId });
        meter();
      }
      if (apiFailure || typeof msg.content === "string") return false;
      for (const b of msg.content) {
        if (type === "assistant") {
          if (b.type === "thinking" && b.thinking) send({ type: "thought", ...scope, text: b.thinking });
          if (b.type === "text" && b.text) {
            if (parentCallId === undefined) lastText = b.text;
            send({ type: "text", ...scope, text: b.text });
          }
        }
        if (b.type === "tool_use" && b.id && b.name) {
          const call = { callId: b.id, tool: b.name, ...scope };
          calls.set(b.id, { tool: b.name, start: performance.now(), ...scope });
          send({ type: "tool.started", ...call, payload: preview(b.input) });
          if (["Agent", "Task"].includes(b.name)) {
            const input = isAgentInput(b.input) ? b.input : undefined;
            send({ type: "subagent.started", ...call, description: label(input?.description),
              subagentType: label(input?.subagent_type) });
          }
        }
        if (b.type === "tool_result" && b.tool_use_id) {
          const callId = b.tool_use_id, call = calls.get(callId);
          if (!call) continue;
          calls.delete(callId);
          const completed = { callId, tool: call.tool, parentCallId: call.parentCallId ?? parentCallId,
            ok: !b.is_error, durationMs: Math.round(performance.now() - call.start) };
          send({ type: "tool.completed", ...completed, payload: preview(b.content) });
          if (["Agent", "Task"].includes(call.tool)) {
            // The async tool result acknowledges launch. Its task notification
            // closes the thread after the child messages have arrived.
            if (completed.ok && isAsyncLaunch(e.tool_use_result)) {
              background.set(callId, call);
              if (e.tool_use_result.agentId) taskCalls.set(e.tool_use_result.agentId, callId);
            } else send({ type: "subagent.completed", ...completed, usage: threadUsage(callId, e.tool_use_result) });
          }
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
        cwd, model, abortController, maxBudgetUsd: budget.maxUsd, persistSession: false, forwardSubagentText: true,
        env: { ...env, PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: ctx.apiKey ?? process.env.ANTHROPIC_API_KEY,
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
        if (step.done) {
          if (!awaitingResult && !background.size) return;
          return yield* new HarnessError();
        }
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
    if (outcome === "failed") send({ type: "error", message: apiError ?? "Claude SDK failed" });
    if (outcome === "budget.exceeded") send({ type: "budget.exceeded",
      costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    send({ ...summary, type: "run.completed" });
    return summary;
  });
}

export const ClaudeSdkHarnessLayer = (factory?: QueryFactory) =>
  Layer.succeed(Harness, new ClaudeSdkHarnessAdapter(factory));
