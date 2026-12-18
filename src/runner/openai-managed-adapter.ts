import { Effect, Layer, Schedule, Schema as S } from "effect";
import { decode, RunContract, type EventBody, type McpServerSpec, type Outcome } from "../contracts/index.ts";
import { runnerPolicy, type RunnerPolicy } from "../contracts/environments.ts";
import { openAIManagedModels } from "../contracts/pricing.ts";
import { emptyUsage } from "../contracts/usage.ts";
import { HarnessError, OpenAIPolicyError, ValidationError } from "../errors.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type OpenAISession, type RunContext } from "./harness.ts";
import { openaiFrames, openaiItems, openaiUsage, resource, turnSchema, type Turn } from "./openai-managed-sse.ts";
import { redact } from "./redact.ts";

export const openaiPolicy = Effect.fnUntraced(function*(policy: RunnerPolicy, servers: readonly McpServerSpec[],
  previous = policy.allowShell) {
  if (previous !== policy.allowShell) {
    return yield* new OpenAIPolicyError({ message: "OpenAI requires a new run after shell changes" });
  }
  if (policy.allowShell && policy.egressMode !== "unrestricted") {
    return yield* new OpenAIPolicyError({ message: "OpenAI shell requires unrestricted egress" });
  }
  for (const server of servers) {
    const url = new URL(server.url);
    if (server.transport === "sse" || url.protocol !== "https:" || url.search || /\/sse\/?$/i.test(url.pathname) ||
        Object.keys(server.headers ?? {}).length) {
      return yield* new OpenAIPolicyError({ message: "OpenAI requires HTTPS Streamable HTTP MCP without extra headers" });
    }
  }
});

interface Options { apiKey: string; fetch?: typeof fetch }
const failure = () => new HarnessError();
const valid = S.is(resource);
const matches = S.Struct({
  data: S.Array(S.Struct({ id: resource, metadata: S.Struct({ request_id: resource }) })), has_more: S.Boolean,
});
const turns = S.Struct({ data: S.Array(turnSchema) });
const page = S.Struct({ data: S.Array(S.Unknown), has_more: S.Boolean, last_id: S.NullOr(resource) });
const readerFor = (response: Response) => Effect.acquireRelease(
  Effect.try({ try: () => response.body!.getReader(), catch: failure }),
  reader => Effect.tryPromise({ try: () => reader.cancel(), catch: failure }).pipe(Effect.timeout(1000), Effect.ignore));
const read = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  Effect.tryPromise({ try: () => reader.read(), catch: failure });

export class OpenAIManagedHarnessAdapter implements HarnessAdapter {
  readonly kind = "openai-managed";
  private options: Options;
  constructor(options: Options) { this.options = options; }
  static layer(options: Options) { return Layer.succeed(Harness, new OpenAIManagedHarnessAdapter(options)); }

  private request = (method: string, path: string, body?: unknown, discard = false) => Effect.tryPromise({
    try: async signal => {
      const response = await (this.options.fetch ?? fetch)("https://api.openai.com/v1/agents/sessions" + path, {
        method, signal, redirect: "manual", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + this.options.apiKey, "OpenAI-Beta": "agents=v1",
          Accept: (!path || (method === "GET" && path.endsWith("/events"))) ? "text/event-stream" : "application/json",
          "Content-Type": "application/json" },
      });
      if (!path && [400, 401, 403, 404, 413, 422, 429].includes(response.status)) return response;
      if (!response.ok || discard) await response.body?.cancel();
      if (!response.ok && !(method === "DELETE" && response.status === 404)) throw failure();
      return response;
    }, catch: failure,
  });

  private get = <A>(path: string, schema: S.Decoder<A>) => Effect.scoped(Effect.gen({ self: this }, function*() {
    const reader = yield* readerFor(yield* this.request("GET", path));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let raw = "", size = 0;
    while (true) {
      const chunk = yield* read(reader);
      if (chunk.done) break;
      if ((size += chunk.value.length) > 4 * 1024 * 1024) return yield* failure();
      raw += decoder.decode(chunk.value, { stream: true });
    }
    return yield* Effect.try({ try: () => S.decodeUnknownSync(schema)(JSON.parse(raw + decoder.decode())), catch: failure });
  })).pipe(Effect.timeout(5000), Effect.mapError(failure));

  private cancel = (id: string) => this.request("POST", "/" + id + "/events",
    { events: [{ type: "agent.session.input.cancel" }] }, true).pipe(Effect.timeout(3000), Effect.ignore);

  closeSession = Effect.fnUntraced({ self: this }, function*(session: string, _vault?: string, interrupt = false,
    _google?: undefined, openai?: OpenAISession) {
    let ids = [session];
    if (!session) {
      // Creation is not idempotent. A lost response can still leave a live session.
      const key = openai?.requestId;
      if (!key || !valid(key)) return yield* failure();
      const found = yield* this.get("?metadata[request_id]=" + key, matches);
      if (!found.data.length && !found.has_more && openai?.lookupUntil && Date.now() >= openai.lookupUntil) return;
      if (!found.data.length || found.has_more || found.data.some(s => s.metadata.request_id !== key)) return yield* failure();
      ids = found.data.map(s => s.id);
    }
    for (const id of ids) {
      if (!valid(id)) return yield* failure();
      if (interrupt) yield* this.cancel(id);
      yield* this.request("DELETE", "/" + id, undefined, true).pipe(Effect.timeout(5000),
        Effect.retry({ schedule: Schedule.spaced(250), times: 1 }), Effect.mapError(failure));
    }
  });

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, harness, model, mcpServers, budget, prompt, allowShell = false } = yield* decode(RunContract, ctx.config);
    const policy = ctx.environment && S.decodeUnknownOption(runnerPolicy)(ctx.environment);
    if (harness !== this.kind || !openAIManagedModels.some(m => m === model) || !policy || policy._tag === "None" ||
        policy.value.allowShell !== allowShell) return yield* new ValidationError({ message: "Invalid request" });
    yield* openaiPolicy(policy.value, mcpServers);
    const previous = ctx.session?.openai;
    if (ctx.session && (!valid(ctx.session.id) || !previous?.turnId || !valid(previous.turnId))) return yield* failure();
    const requestId = previous?.requestId ?? crypto.randomUUID();
    const lookupUntil = Date.now() + 24 * 60 * 60 * 1000;
    let rejected = false, provisional = false;
    let session = ctx.session?.id ?? "", registered = !!ctx.session && !!ctx.onSession;
    const persist = (turnId?: string) => ctx.onSession ? ctx.onSession(session, undefined, undefined, { requestId, turnId, lookupUntil: session ? undefined : lookupUntil })
      .pipe(Effect.tap(() => Effect.sync(() => { registered = true; })), Effect.uninterruptible) : Effect.void;
    const secrets = [this.options.apiKey, ...mcpServers.map(s => s.bearerToken), ...ctx.secrets ?? []];
    const start = performance.now();
    const limit = Math.floor((Math.round(budget.maxUsd * 1e9) + (ctx.session?.usage.costUsdNanos ?? 0)) / 1e7);
    let seq = 0, warned = false, submitted = false, reconnected = false;
    let usage = emptyUsage(), root = "";
    let outcome: Outcome = "failed";
    function send(event: EventBody) {
      ctx.trace?.(redact(event, secrets));
      emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...event });
    }
    const items = openaiItems(send, secrets);
    const request = this.request, get = this.get;
    const path = () => "/" + session;
    let metered = false;
    function meter(raw: NonNullable<Turn["usage"]>) {
      if (metered) return;
      usage = openaiUsage(model, raw);
      metered = true;
      send({ type: "usage", usage });
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
    }
    const latestTurn = Effect.fnUntraced(function*() {
      const snapshot = yield* get(path() + "/turns?order=desc&limit=100", turns);
      const latest = snapshot.data.find(t => t.subagent_id === null);
      if (latest?.id !== previous?.turnId && latest?.session_id === session) return latest;
    });
    // Budget events and external interrupts can precede the terminal usage event.
    // Charge at most once, while the turn still exists, even on fiber interruption.
    let pendingUsage: Turn["usage"] = null;
    const settle = Effect.gen(function*() {
      if (!session || !submitted || metered) return;
      for (let i = 0; i < 3; i++) {
        if (i) yield* Effect.sleep(250 * i);
        const turn = root ? yield* get(path() + "/turns/" + root, turnSchema) : yield* latestTurn();
        if (turn && turn.session_id === session && turn.subagent_id === null && (!root || turn.id === root) && turn.usage) {
          pendingUsage = turn.usage;
          if (["completed", "failed", "cancelled"].includes(turn.status)) break;
        }
      }
    }).pipe(Effect.timeout(3000), Effect.ignoreCause,
      Effect.andThen(Effect.sync(() => { if (pendingUsage) meter(pendingUsage); })), Effect.ignoreCause);
    const complete = Effect.fnUntraced(function*(turn: Turn) {
      if (turn.session_id !== session || turn.subagent_id !== null || turn.id === previous?.turnId) return yield* failure();
      root = turn.id;
      const url = path() + "/turns/" + root;
      if (!turn.usage && turn.error?.code === "session_budget_exceeded") return "budget.exceeded" as const;
      for (let i = 0; !turn.usage && i < 4; i++) {
        yield* Effect.sleep(250 * (i + 1));
        turn = yield* get(url, turnSchema);
        if (turn.id !== root || turn.session_id !== session || turn.subagent_id !== null) return yield* failure();
      }
      if (turn.usage) meter(turn.usage);
      if (usage.costUsdNanos / 1e9 >= budget.maxUsd) return "budget.exceeded" as const;
      if (turn.error?.code === "session_budget_exceeded") return "budget.exceeded" as const;
      if (turn.status === "cancelled") return "cancelled" as const;
      if (turn.status !== "completed" || !turn.usage) return "failed" as const;
      if (reconnected) {
        items.resetText();
        let cursor = "";
        for (let i = 0; ; i++) {
          if (i >= 64) return yield* failure();
          const result = yield* get(url + "/items?order=asc&limit=100" + cursor, page);
          for (const item of result.data) items.accept(item, root, true);
          if (!result.has_more) break;
          if (!result.last_id) return yield* failure();
          cursor = "&after=" + result.last_id;
        }
      }
      yield* persist(root);
      items.finish();
      return "completed" as const;
    });

    const seen = new Set<string>();
    const stream = Effect.fnUntraced(function*() {
      const resume = !!session;
      const feed = openaiFrames();
      let frames = feed(new Uint8Array());
      const next = Effect.fnUntraced(function*(reader: ReadableStreamDefaultReader<Uint8Array>) {
        while (true) {
          const event = frames.next();
          if (!event.done) return event.value;
          const part = yield* read(reader);
          if (part.done) return yield* failure();
          frames = feed(part.value);
        }
      });
      const create = Effect.gen(function*() {
        yield* persist();
        provisional = registered;
        submitted = true;
        const response = yield* request("POST", "", {
          agent: { model, tools: mcpServers.map(s => ({ type: "mcp", server_label: s.name, required: true,
            connection_origin: "service", transport: { type: "http", server_url: s.url, authorization: "Bearer " + s.bearerToken } })) },
          environment: allowShell ? { type: "openai_hosted", network: { access: "enabled" } } : { type: "none" },
          input: prompt, metadata: { request_id: requestId }, spend_control: { limit }, stream: true,
        });
        if (!response.ok) {
          rejected = true;
          yield* Effect.tryPromise({ try: async () => { await response.body?.cancel(); }, catch: failure })
            .pipe(Effect.timeout(1000), Effect.ignore);
          return yield* failure();
        }
        const reader = yield* readerFor(response);
        const first = yield* next(reader);
        if (first.type !== "agent.session.created" || !first.session) return yield* failure();
        session = first.session.id;
        registered = false;
        yield* persist();
        return reader;
      });
      // Mask interruption only across bounded creation and handle transfer.
      const reader = resume ? yield* readerFor(yield* request("GET", path() + "/events"))
        : yield* create.pipe(Effect.timeout(15000), Effect.mapError(failure), Effect.uninterruptible);
      send({ type: "status", state: "running" });
      if (resume) {
        // Live SSE has no replay cursor. Subscribe before checking saved turns.
        const latest = yield* latestTurn();
        if (latest) {
          root = latest.id;
          if (["completed", "failed", "cancelled"].includes(latest.status)) {
            reconnected = true;
            return yield* complete(latest);
          }
        }
      }
      while (true) {
        const event = yield* next(reader);
        if (seen.has(event.event_id)) continue;
        if (seen.size >= 16384 || (event.session_id && event.session_id !== session) ||
            (event.session && event.session.id !== session)) return yield* failure();
        seen.add(event.event_id);
        if (event.type === "agent.session.created") continue;
        if (event.type === "agent.session.budget_reached") return "budget.exceeded" as const;
        if (!event.type.startsWith("agent.session.turn.")) return "failed" as const;
        const turn = event.turn;
        if (turn) {
          if (turn.subagent_id !== null || turn.id === previous?.turnId) continue;
          if (turn.session_id !== session || (root && turn.id !== root)) return yield* failure();
          root = turn.id;
          if (["completed", "failed", "cancelled"].includes(turn.status)) return yield* complete({ ...turn, usage: turn.usage ?? event.usage ?? null });
        } else if (root && event.item) items.accept(event.item, root, event.type.endsWith(".done"));
      }
    });
    const work = Effect.gen(function*() {
      send({ type: "run.started", harness, model });
      if (!limit) return "budget.exceeded" as const;
      if (previous) {
        yield* request("POST", path(), { spend_control: { limit } }, true);
        submitted = true;
        yield* request("POST", path() + "/events", { events: [{ type: "agent.session.input.message",
          input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }] }] }, true);
        reconnected = true;
      }
      return yield* Effect.scoped(stream()).pipe(Effect.retry({
        schedule: Schedule.spaced(250), times: 2, while: error => {
          if (!session || (!registered && ctx.onSession) || error._tag !== "HarnessError") return false;
          reconnected = true;
          send({ type: "status", state: "retrying" });
          return true;
        },
      }));
    }).pipe(Effect.catchDefect(() => Effect.fail(failure())));
    const result: Outcome = yield* withDeadline(work, ctx).pipe(
      Effect.catch(error => Effect.succeed<Outcome>(error._tag === "RunCancelledError" ? "cancelled" :
        error._tag === "RunTimeoutError" ? "timeout" : "failed")),
      Effect.tap(value => Effect.sync(() => { outcome = value; })),
      Effect.ensuring(Effect.gen({ self: this }, function*() {
        const stopping = session && submitted && !metered;
        if (stopping) yield* this.cancel(session);
        yield* settle;
        if (!rejected) {
          if (registered || (!submitted && !session)) return;
          yield* this.closeSession(session, undefined, !stopping && outcome !== "completed", undefined, { requestId });
        }
        // Retire the write-ahead marker on definite rejection or after compensating
        // deletion when saving the assigned session ID failed.
        if (provisional && ctx.onSessionClosed) yield* ctx.onSessionClosed();
      }).pipe(Effect.catch(() => Effect.logWarning("OpenAI cleanup pending")))),
    );
    if (result === "budget.exceeded") send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    if (result === "failed") send({ type: "error", message: "OpenAI managed session failed" });
    const summary = { runId, outcome: result, durationMs: Math.round(performance.now() - start), usage };
    send({ type: "run.completed", ...summary });
    return summary;
  });
}
