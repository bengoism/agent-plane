import { Effect, Layer, Schedule, Schema as S } from "effect";
import { GooglePolicyError, HarnessError, ValidationError } from "../errors.ts";
import { decode, RunContract, type EventBody, type McpServerSpec, type Outcome } from "../contracts/index.ts";
import { runnerPolicy } from "../contracts/environments.ts";
import { isGoogleManagedModel, priceUsdNanos } from "../contracts/pricing.ts";
import { emptyUsage } from "../contracts/usage.ts";
import { Harness, withDeadline, type Emit, type GoogleSession, type HarnessAdapter, type RunContext } from "./harness.ts";
import { googleFrames, googleSteps, googleUsage, resourceId } from "./google-managed-sse.ts";
import { redact } from "./redact.ts";

const agent = "antigravity-preview-09-2026";
const deny = {
  type: "inline", target: ".agents/hooks.json",
  content: JSON.stringify({ policy: { pre_tool_execution: [{
    matcher: "code_execution|view_file|write_to_file|replace_file_content|list_dir|delete_file",
    hooks: [{ type: "command", command: `echo '{"decision":"deny","reason":"Disabled by policy"}'` }],
  }] } }),
};

export const googlePolicy = Effect.fnUntraced(function*(shell: boolean, servers: readonly McpServerSpec[], previous = shell) {
  if (!shell && !servers.length) {
    return yield* new GooglePolicyError({ message: "Google requires shell access or at least one MCP server" });
  }
  if (previous !== shell) {
    return yield* new GooglePolicyError({ message: "Start a new Google run after changing shell access" });
  }
  for (const server of servers) {
    const url = new URL(server.url);
    if (!/^[a-z0-9_-]+$/.test(server.name) || server.transport === "sse" ||
        url.protocol !== "https:" || url.search || /\/sse\/?$/i.test(url.pathname)) {
      return yield* new GooglePolicyError({ message: "Google requires lowercase MCP names and Streamable HTTP over HTTPS" });
    }
    if (Object.keys(server.headers ?? {}).length) {
      return yield* new GooglePolicyError({ message: "Google does not support extra MCP headers securely" });
    }
  }
});

interface Options {
  apiKey: string;
  retainInteractions?: boolean;
  fetch?: typeof fetch;
}

const failure = () => new HarnessError();
const valid = S.is(resourceId);
export class GoogleManagedHarnessAdapter implements HarnessAdapter {
  readonly kind = "google-managed";
  private options: Options;
  constructor(options: Options) { this.options = options; }

  static layer(options: Options) {
    return Layer.succeed(Harness, new GoogleManagedHarnessAdapter(options));
  }

  private request = (method: string, path: string, body?: unknown, cleanup = false) => Effect.tryPromise({
    try: async signal => {
      const response = await (this.options.fetch ?? fetch)("https://generativelanguage.googleapis.com/v1beta/" + path, {
        method, signal, redirect: "manual", body: JSON.stringify(body),
        headers: { "x-goog-api-key": this.options.apiKey, "content-type": "application/json" },
      });
      if (!response.ok || cleanup || path === "credentials") await response.body?.cancel();
      if (!response.ok && !(cleanup && response.status === 404)) throw failure();
      return response;
    },
    catch: failure,
  });

  closeSession = Effect.fnUntraced({ self: this }, function*(session: string, _vault?: string, interrupt = false,
    google?: GoogleSession) {
    const { environmentId, interactionIds = [], credentialIds = [] } = google ?? {};
    const interactions = [...new Set([...interactionIds, ...(session ? [session] : [])])].reverse();
    if ((environmentId && !valid(environmentId)) || ![...interactions, ...credentialIds].every(valid)) return yield* failure();
    const clean = (method: string, path: string) => Effect.isSuccess(
      this.request(method, path, undefined, true).pipe(Effect.timeout(5000)));
    const cancelled = !session || !interrupt || (yield* clean("POST", "interactions/" + session + "/cancel"));
    const removed = !environmentId || (yield* clean("DELETE", "environments/" + environmentId));
    const paths = credentialIds.map(id => "credentials/" + id);
    if (!this.options.retainInteractions) paths.push(...interactions.map(id => "interactions/" + id));
    const results = yield* Effect.forEach(paths, path => clean("DELETE", path), { concurrency: 4 });
    if (!cancelled || !removed || results.includes(false)) return yield* failure();
  });

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, harness, model, mcpServers, budget, prompt, allowShell = false } = yield* decode(RunContract, ctx.config);
    const policy = ctx.environment && S.decodeUnknownOption(runnerPolicy)(ctx.environment);
    if (harness !== this.kind || !isGoogleManagedModel(model) || !policy || policy._tag === "None" ||
        allowShell !== policy.value.allowShell) return yield* new ValidationError({ message: "Invalid request" });
    yield* googlePolicy(allowShell, mcpServers);
    const { allowedHosts, egressMode } = policy.value;
    const previous = ctx.session?.google;
    if (ctx.session && (!previous?.environmentId || !valid(previous.environmentId) || !valid(ctx.session.id) ||
        previous.credentialIds.length !== mcpServers.length || !previous.credentialIds.every(valid))) return yield* failure();
    const credentialIds = previous?.credentialIds ?? mcpServers.map(() => crypto.randomUUID());
    let google: GoogleSession = previous ?? { credentialIds, interactionIds: [] };
    const tools = mcpServers.map(({ name, url }, i) => ({ type: "mcp_server", name, url, credential: credentialIds[i] }));
    const outputRate = priceUsdNanos(model, { ...emptyUsage(), outputTokens: 1 });
    const limit = Math.min(1_000_000, Math.floor(Math.round(budget.maxUsd * 1e9) / outputRate));
    const body = {
      agent, input: prompt, previous_interaction_id: ctx.session?.id, stream: true, background: true, store: true,
      agent_config: { type: "antigravity", model, max_total_tokens: limit },
      system_instruction: "Use only the configured tools and respect the environment policy.",
      tools: allowShell ? [{ type: "code_execution" }, ...tools] : tools,
      environment: {
        type: "remote", environment_id: previous?.environmentId,
        sources: !previous && !allowShell ? [deny] : undefined,
        network: egressMode === "unrestricted" ? { allowlist: [{ domain: "*" }] }
          : allowedHosts.length ? { allowlist: allowedHosts.map(domain => ({ domain })) } : "disabled",
      },
    };
    const secrets = [this.options.apiKey, ...credentialIds, ...mcpServers.map(s => s.bearerToken), ...ctx.secrets ?? []];
    const start = performance.now();
    let seq = 0, warned = false, registered = false, session = "";
    let usage = emptyUsage();
    let outcome: Outcome = "failed";
    function send(event: EventBody) {
      ctx.trace?.(redact(event, secrets));
      emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...event });
    }
    function meter(raw: Parameters<typeof googleUsage>[1]) {
      const next = googleUsage(model, raw);
      if (next.costUsdNanos < usage.costUsdNanos) throw failure();
      if (next.costUsdNanos !== usage.costUsdNanos) send({ type: "usage", usage: next });
      usage = next;
      if (!warned && usage.costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      return usage.costUsdNanos / 1e9 >= budget.maxUsd;
    }

    const steps = googleSteps(send, secrets);
    const request = this.request;
    const persist = () => ctx.onSession ? ctx.onSession(session, undefined, google).pipe(
      Effect.tap(() => Effect.sync(() => { registered = true; })), Effect.uninterruptible) : Effect.void;
    const read = Effect.fnUntraced(function*() {
      const reconnect = !!session;
      if (reconnect) send({ type: "status", state: "retrying" });
      const response = reconnect ? request("GET", "interactions/" + session + "?stream=true")
        : request("POST", "interactions", body);
      const reader = yield* Effect.acquireRelease(response.pipe(Effect.map(r => r.body!.getReader())),
        r => Effect.tryPromise({ try: () => r.cancel(), catch: failure }).pipe(Effect.ignore), { interruptible: true });
      const feed = googleFrames(), step = steps.connect();
      while (true) {
        const part = yield* Effect.tryPromise({ try: () => reader.read(), catch: failure });
        if (part.done) return yield* failure();
        for (const event of feed(part.value)) {
          const info = event.interaction;
          if (event.type === "error") return "failed" as const;
          if (event.type === "interaction.created") {
            if (!info || (session && session !== info.id)) throw failure();
            if (!session) {
              session = info.id;
              registered = false;
              google = { credentialIds, environmentId: info.environment_id ?? previous?.environmentId,
                interactionIds: [...google.interactionIds, session] };
              yield* persist();
              send({ type: "status", state: "running" });
            }
            continue;
          }
          if (!session) throw failure();
          if (event.type === "interaction.completed") {
            if (info?.id !== session) throw failure();
            if (info.environment_id && !google.environmentId) {
              google = { ...google, environmentId: info.environment_id };
              registered = false;
              yield* persist();
            }
            const exceeded = info.usage && meter(info.usage);
            steps.finish();
            if (exceeded || info.status === "incomplete") return "budget.exceeded" as const;
            if (info.status === "cancelled") return "cancelled" as const;
            return info.status === "completed" && google.environmentId && info.usage ? "completed" as const : "failed" as const;
          }
          if (step(event) && event.usage && meter(event.usage)) return "budget.exceeded" as const;
        }
      }
    });
    const work = Effect.gen(function*() {
      send({ type: "run.started", harness, model });
      if (!limit) return "budget.exceeded" as const;
      if (!previous && credentialIds.length) {
        // Write the random IDs before the first POST so partial setup is recoverable.
        yield* persist();
        for (const [i, server] of mcpServers.entries()) {
          yield* request("POST", "credentials", { id: credentialIds[i], type: "bearer_token", token: server.bearerToken });
        }
      }
      // Never replay the non-idempotent create. Only resume a known interaction.
      return yield* Effect.scoped(read()).pipe(Effect.retry({
        schedule: Schedule.spaced(250), times: 2, while: error => !!session && error._tag === "HarnessError",
      }));
    }).pipe(Effect.catchDefect(() => Effect.fail(failure())));
    const result: Outcome = yield* withDeadline(work, ctx).pipe(
      Effect.catch(error => Effect.succeed<Outcome>(error._tag === "RunCancelledError" ? "cancelled" :
        error._tag === "RunTimeoutError" ? "timeout" : "failed")),
      Effect.tap(value => Effect.sync(() => { outcome = value; })),
      Effect.ensuring(Effect.suspend(() => {
        if (registered || (!session && (previous || !credentialIds.length))) return Effect.void;
        return this.closeSession(session, undefined, outcome !== "completed", google).pipe(
          Effect.catch(() => Effect.logWarning("Google cleanup pending")));
      })),
    );
    if (result === "budget.exceeded") {
      send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    }
    if (result === "failed") send({ type: "error", message: "Google managed session failed" });
    const summary = { runId, outcome: result, durationMs: Math.round(performance.now() - start), usage };
    send({ type: "run.completed", ...summary });
    return summary;
  });
}
