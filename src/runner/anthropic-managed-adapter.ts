import { Effect, Layer, Schema as S } from "effect";
import { HarnessError, ValidationError } from "../errors.ts";
import { decode, RunContract, type EventBody, type Outcome, type Usage } from "../contracts/index.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type RunContext } from "./harness.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { mask, redact } from "./redact.ts";

const id = S.String.check(S.isPattern(/^[\w-]+$/));
const resource = S.Struct({ id });
const count = S.Int.check(S.isGreaterThanOrEqualTo(0)).pipe(S.withDecodingDefaultKey(Effect.succeed(0)));
const counters = S.Struct({
  input_tokens: count, output_tokens: count, cache_read_input_tokens: count,
  cache_creation: S.optionalKey(S.Struct({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count })),
});
const timestamp = S.String.check(
  S.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/),
  S.makeFilter(t => Number.isFinite(Date.parse(t))),
);
const event = S.Struct({
  id, type: S.String, processed_at: S.optionalKey(S.NullOr(timestamp)),
  input: S.optionalKey(S.Unknown), content: S.optionalKey(S.Unknown), usage: S.optionalKey(S.Unknown),
  name: S.optionalKey(S.String), mcp_server_name: S.optionalKey(S.String),
  mcp_tool_use_id: S.optionalKey(id), tool_use_id: S.optionalKey(id), is_error: S.optionalKey(S.NullOr(S.Boolean)),
  session_thread_id: S.optionalKey(S.NullOr(id)), agent_name: S.optionalKey(S.String),
  stop_reason: S.optionalKey(S.NullOr(S.Struct({ type: S.String }))),
});
const page = S.Struct({ data: S.Array(S.Unknown), next_page: S.optionalKey(S.NullOr(S.String)) });
const contentBlocks = S.Array(S.Struct({ type: S.String, text: S.optionalKey(S.String) }));
const snapshotSchema = S.Struct({ usage: counters });

interface Options {
  apiKey: string;
  agentId: string;
  environmentId: string;
  fetch?: typeof fetch;
  pollMs?: number;
}

export class AnthropicManagedHarnessAdapter implements HarnessAdapter {
  readonly kind = "anthropic-managed";
  private options: Options;
  constructor(options: Options) { this.options = options; }

  static layer(options: Options) {
    return Layer.succeed(Harness, new AnthropicManagedHarnessAdapter(options));
  }

  private request = (path: string, body?: unknown, method = body ? "POST" : "GET", cleanup = false) =>
    Effect.tryPromise({
      try: async signal => {
        const response = await (this.options.fetch ?? fetch)("https://api.anthropic.com/v1/" + path, {
          method, signal, redirect: "manual", body: JSON.stringify(body),
          headers: {
            "x-api-key": this.options.apiKey, "anthropic-version": "2023-06-01",
            "anthropic-beta": "managed-agents-2026-04-01", "content-type": "application/json",
          },
        });
        if (!response.ok) {
          await response.body?.cancel();
          if (cleanup && response.status === 404) return;
          throw new Error("Managed API request failed");
        }
        return response.status === 204 ? undefined : await response.json() as unknown;
      },
      catch: () => new HarnessError(),
    });

  closeSession = Effect.fnUntraced({ self: this }, function*(session: string, vault?: string, interrupt = false) {
    if ((session && !S.is(id)(session)) || (vault && !S.is(id)(vault))) return yield* new HarnessError();
    if (session && interrupt) {
      yield* this.request("sessions/" + session + "/events", { events: [{ type: "user.interrupt" }] })
        .pipe(Effect.timeout(3000), Effect.ignore);
    }
    const cleanup = [];
    if (session) cleanup.push(this.request("sessions/" + session + "/archive", {}, "POST", true));
    if (vault) cleanup.push(this.request("vaults/" + vault, undefined, "DELETE", true));
    // Wait for both attempts even if one of them fails.
    const results = yield* Effect.forEach(cleanup, task => Effect.isSuccess(task.pipe(Effect.timeout(5000))),
      { concurrency: "unbounded" });
    if (results.includes(false)) return yield* new HarnessError();
  });

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, harness, model, mcpServers, budget, prompt } = yield* decode(RunContract, ctx.config);
    const cents = Math.round(budget.maxUsd * 100);
    if (harness !== this.kind || model !== "claude-opus-5-5" || cents / 100 !== budget.maxUsd ||
        mcpServers.some(s => s.headers && Object.keys(s.headers).length)) {
      return yield* new ValidationError({ message: "Invalid request" });
    }
    const { apiKey, agentId, environmentId, pollMs = 1000 } = this.options;
    const secrets = [apiKey, ...mcpServers.map(s => s.bearerToken), ...ctx.secrets ?? []];
    const start = performance.now();
    const request = this.request;
    let usage = ctx.session?.usage ?? emptyUsage();
    let session = ctx.session?.id ?? "";
    let vault = ctx.session?.vault;
    let outcome: Outcome = "failed";
    let registered = !!ctx.session;
    let vaultRegistered = false;
    let seq = 0;
    let warned = usage.costUsdNanos / 1e9 >= budget.softWarnUsd;
    const send = (body: EventBody) => emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...body });
    const trace = (value: unknown) => ctx.trace?.(redact(value, secrets));

    function update(raw: unknown) {
      const u = S.decodeUnknownSync(counters)(raw);
      const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const writes = hour + (u.cache_creation?.ephemeral_5m_input_tokens ?? 0);
      const next: Usage = addUsage(model, emptyUsage(), {
        inputTokens: u.input_tokens + writes + u.cache_read_input_tokens,
        cachedInputTokens: u.cache_read_input_tokens, cacheWriteInputTokens: writes, outputTokens: u.output_tokens,
      });
      next.costUsdNanos += hour * 3000; // 2x base rate instead of the 5-minute 1.25x
      if (!Number.isSafeInteger(next.costUsdNanos) || next.costUsdNanos < usage.costUsdNanos) {
        throw new Error("Invalid usage");
      }
      usage = next;
      send({ type: "usage", usage });
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      return costUsdNanos / 1e9 >= budget.maxUsd;
    }

    const preview = (value: unknown) => JSON.stringify(redact(value, secrets))?.slice(0, 4096);
    const calls = new Map<string, { tool: string; time: number; parentCallId?: string }>();
    function observe(e: typeof event.Type) {
      const time = e.processed_at ? Date.parse(e.processed_at) : Date.now();
      const scope = e.session_thread_id ? { parentCallId: mask(e.session_thread_id, secrets) } : {};
      switch (e.type) {
        case "agent.message": {
          const content = S.decodeUnknownSync(contentBlocks)(e.content);
          const text = content.filter(b => b.type === "text").map(b => b.text).join("\n");
          if (text) send({ type: "text", ...scope, text: mask(text, secrets) });
          break;
        }
        case "agent.thinking": send({ type: "thought", ...scope, text: "Thinking" }); break;
        case "agent.tool_use":
        case "agent.mcp_tool_use": {
          const tool = mask(e.name ?? e.type, secrets);
          calls.set(e.id, { tool, time, ...scope });
          send({ type: "tool.started", ...scope, callId: mask(e.id, secrets), tool, payload: preview(e.input),
            server: e.mcp_server_name && mask(e.mcp_server_name, secrets) });
          break;
        }
        case "agent.tool_result":
        case "agent.mcp_tool_result": {
          const callId = S.decodeUnknownSync(id)(e.mcp_tool_use_id ?? e.tool_use_id);
          const call = calls.get(callId);
          send({ type: "tool.completed", callId: mask(callId, secrets), tool: call?.tool ?? e.type,
            parentCallId: call?.parentCallId ?? scope.parentCallId, ok: !e.is_error, payload: preview(e.content),
            durationMs: call && Math.max(0, time - call.time) });
          break;
        }
        case "session.thread_created":
        case "session.thread_status_idle":
        case "session.thread_status_terminated":
          send({ type: e.type === "session.thread_created" ? "subagent.started" : "subagent.completed",
            tool: mask(e.agent_name ?? "thread", secrets), callId: mask(S.decodeUnknownSync(id)(e.session_thread_id), secrets) });
          break;
        case "session.status_running": send({ type: "status", state: "running" }); break;
        case "session.status_rescheduled": send({ type: "status", state: "retrying" }); break;
      }
    }

    const work = Effect.gen(function*() {
      send({ type: "run.started", harness, model });
      if (!session) {
        if (mcpServers.length) {
          vault = S.decodeUnknownSync(resource)(yield* request("vaults", { display_name: runId })).id;
          if (ctx.onVault) {
            yield* ctx.onVault(vault).pipe(
              Effect.andThen(Effect.sync(() => { vaultRegistered = true; })),
              Effect.uninterruptible,
            );
          }
          for (const s of mcpServers) {
            yield* request("vaults/" + vault + "/credentials", {
              display_name: s.name, auth: { type: "static_bearer", mcp_server_url: s.url, token: s.bearerToken },
            });
          }
        }
        session = S.decodeUnknownSync(resource)(yield* request("sessions", {
          agent: { type: "agent_with_overrides", id: agentId, model: { id: model },
            mcp_servers: mcpServers.map(({ name, url }) => ({ type: "url", name, url })) },
          environment_id: environmentId, vault_ids: vault ? [vault] : [],
          budget: { type: "limit", max_list_cost: { currency: "USD", amount: String(cents) } },
        })).id;
        if (ctx.onSession) {
          yield* ctx.onSession(session, vault).pipe(
            Effect.andThen(Effect.sync(() => { registered = true; })),
            Effect.uninterruptible,
          );
        }
      }
      const path = "sessions/" + S.decodeUnknownSync(id)(session);
      const sent = yield* request(path + "/events", {
        events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
      });
      const message = S.decodeUnknownSync(event)(S.decodeUnknownSync(page)(sent).data[0]);
      // Inclusive watermark plus ID dedup handles overlapping pages and timestamp ties.
      let since = message.processed_at;
      let started = false;
      const seen = new Set<string>();
      let stop: string | undefined;
      while (!stop) {
        const query = new URLSearchParams({ order: "asc" });
        if (since) query.set("created_at[gte]", since);
        do {
          const result = S.decodeUnknownSync(page)(yield* request(path + "/events?" + query));
          for (const raw of result.data) {
            const e = S.decodeUnknownSync(event)(raw);
            if (e.id === message.id) started = true;
            if (seen.has(e.id)) continue;
            seen.add(e.id);
            if (!started) continue; // An overlapping poll can include earlier turns again.
            since = e.processed_at ?? since;
            trace(raw);
            observe(e);
            if (e.type === "session.usage" && update(e.usage)) stop = "budget_reached";
            if (e.type === "session.status_terminated") stop = "terminated";
            if (e.type === "session.status_idle") stop = e.stop_reason?.type ?? "unknown";
            if (stop) break;
          }
          if (stop || !result.next_page) break;
          query.set("page", result.next_page);
        } while (true);
        if (!stop) yield* Effect.sleep(pollMs);
      }
      if (stop === "budget_reached") {
        outcome = "budget.exceeded";
        const snapshot = S.decodeUnknownSync(snapshotSchema)(yield* request(path));
        update(snapshot.usage);
      } else {
        const snapshot = S.decodeUnknownSync(snapshotSchema)(yield* request(path));
        trace({ type: "usage.snapshot", usage: snapshot.usage });
        if (update(snapshot.usage)) outcome = "budget.exceeded";
        else if (stop === "end_turn") outcome = "completed";
      }
      return outcome;
    }).pipe(Effect.catchDefect(() => Effect.fail(new HarnessError())));
    const result: Outcome = yield* withDeadline(work, ctx).pipe(
      Effect.catch(error => Effect.succeed<Outcome>(outcome === "budget.exceeded" ? outcome :
        error._tag === "RunCancelledError" ? "cancelled" : error._tag === "RunTimeoutError" ? "timeout" : "failed")),
      Effect.ensuring(Effect.suspend(() => {
        if (registered || (vaultRegistered && !session)) return Effect.void;
        return this.closeSession(session, vault, outcome !== "completed").pipe(
          Effect.catch(() => Effect.logWarning("Managed cleanup failed")));
      })),
    );
    outcome = result;
    if (outcome === "budget.exceeded") {
      send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    }
    if (outcome === "failed") send({ type: "error", message: "Managed session failed" });
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    send({ type: "run.completed", ...summary });
    return summary;
  });
}
