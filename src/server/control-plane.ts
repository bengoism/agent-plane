import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Cause, Context, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Option, Queue, Semaphore } from "effect";
import { decode, isHostedHarness, type HostedKind, RunContract, type EventBody, type NormalizedRunEvent, type Outcome, type RunConfig,
  type RunSummary, type Usage } from "../contracts/index.ts";
import { AuthError, BudgetExceededError, CapacityError, ConflictError, HarnessError, RunTimeoutError, StorageError,
  ForbiddenError, MonthlyBudgetExceededError, ProviderUnavailableError, UnavailableError, ValidationError } from "../errors.ts";
import { emptyUsage } from "../contracts/usage.ts";
import { mask, maskKnownSecrets, redact } from "../runner/redact.ts";
import { Harness, runHarness, type HarnessLayer, type RunContext, type RunError } from "../runner/harness.ts";
import { ControlPlaneStore, TraceBlobStore, type CleanupHandle, type ProjectRecord, type Run } from "../storage/index.ts";
import { TraceBuffer } from "../storage/trace.ts";
import { capacity, decodeCreate, hash, validateInput, type Options } from "./config.ts";
import { OpenAIManagedHarnessAdapter, openaiPolicy } from "../runner/openai-managed-adapter.ts";
import { GoogleManagedHarnessAdapter, googlePolicy } from "../runner/google-managed-adapter.ts";
import { AnthropicManagedHarnessAdapter } from "../runner/anthropic-managed-adapter.ts";
import { open, seal } from "../storage/crypto.ts";
import type { Environment } from "../contracts/environments.ts";
import { requireEnvironment } from "./environments.ts";
import { providerKeys } from "./projects.ts";
import { WebhookDispatcher, type Notification } from "./dispatcher.ts";

interface Job {
  environment: Environment;
  run: Run;
  projectId: string;
  config: RunConfig;
  adapter: HarnessLayer;
  apiKey: string;
  secrets: string[];
  handle?: CleanupHandle;
  hook?: (event: Notification) => void;
  cancelled?: boolean;
  finalizing?: boolean;
  worker?: Fiber.Fiber<RunSummary, RunError>;
  trace: TraceBuffer;
}

// Only encrypted follow-up input survives a turn. In particular, never
// cache a managed adapter, which closes over its provider key.
interface IdleSession {
  projectId: string;
  run: Run;
  handle?: CleanupHandle;
  continuation: Uint8Array;
  expiry?: Fiber.Fiber<void>;
}

const maxIdleSessions = 64;

function cumulative(base: Usage, turn: Usage): Usage {
  const total = emptyUsage();
  for (const k of Object.keys(total) as (keyof Usage)[]) {
    total[k] = base[k] + turn[k];
    if (!Number.isSafeInteger(total[k]) || total[k] < 0) throw new Error("Usage overflow");
  }
  return total;
}

function sanitize(event: EventBody, secrets: string[]) {
  const fields = ["tool", "server", "callId", "parentCallId", "description", "subagentType", "path", "message", "text", "payload", "method"];
  return Object.fromEntries(Object.entries(event).map(([k, v]) =>
    [k, fields.includes(k) && typeof v === "string" ? mask(v, secrets) : v])) as EventBody;
}

const interrupted = Effect.fnUntraced(function*(store: ControlPlaneStore, id: string, project: string) {
  const run = yield* store.get(id, project);
  if (!run || run.status !== "running") return;
  run.status = "failed";
  run.errorMessage = "Run interrupted";
  run.completedAt = new Date().toISOString();
  yield* store.append(run, { type: "run.completed", seq: ++run.lastSeq, ts: run.completedAt,
    runId: run.id, usage: run.usage, outcome: "failed", durationMs: run.durationMs });
});

function cleanup(store: ControlPlaneStore, adapter: HarnessLayer | undefined, handle: CleanupHandle, interrupt: boolean, project: string) {
  const { runId, session, vault } = handle;
  const close = Effect.gen(function*() {
    const harness = yield* Harness;
    if (!harness.closeSession) return yield* new HarnessError();
    yield* (handle.openai ? harness.closeSession(session, vault, interrupt, undefined, handle.openai)
      : handle.google ? harness.closeSession(session, vault, interrupt, handle.google)
      : harness.closeSession(session, vault, interrupt));
    yield* store.removeHandle(runId, project);
  });
  return (adapter ? Effect.provide(close, adapter) : Effect.fail(new HarnessError())).pipe(
    Effect.as(true),
    Effect.catchCause(() => Effect.logWarning("Managed cleanup pending for run", runId).pipe(Effect.as(false))));
}

const resolveHarness = Effect.fnUntraced(function*(options: Options, project: ProjectRecord, kind: Run["harness"]) {
  const keys = yield* providerKeys(options.encryptionKey, project);
  // Never put hosted resources in the same platform account as a runner key.
  // A shell-enabled CLI can read its own process environment.
  const platform = options.platform;
  const managedKey = platform?.googleManagedApiKey ?? (!options.adapters.agy ? platform?.geminiApiKey : undefined);
  const openai = platform?.openaiManagedApiKey ?? (!options.adapters.codex ? platform?.codexApiKey : undefined);
  const apiKey = kind === "codex" ? keys.codexApiKey ?? options.platform?.codexApiKey
    : kind === "openai-managed" ? keys.openaiApiKey ?? openai
    : kind === "google-managed" ? keys.geminiApiKey ?? managedKey
    : kind === "agy" ? keys.geminiApiKey ?? platform?.geminiApiKey
    : keys.anthropicApiKey ?? options.platform?.anthropicApiKey;
  if (!apiKey ||
      ((kind === "codex" || kind === "openai-managed") && !/^[!-~]+$/.test(apiKey)) ||
      (kind === "openai-managed" && options.adapters.codex &&
        (apiKey === platform?.codexApiKey?.trim() || apiKey === keys.codexApiKey)) ||
      (kind === "codex" && (apiKey === platform?.openaiManagedApiKey?.trim() || apiKey === keys.openaiApiKey)) ||
      (kind === "google-managed" && options.adapters.agy && apiKey === platform?.geminiApiKey) ||
      (kind === "agy" && apiKey === platform?.googleManagedApiKey)) return yield* new ProviderUnavailableError();
  const { managedAgentId: agentId, managedEnvironmentId: environmentId } = keys;
  const adapter = kind === "anthropic-managed"
    ? options.managed ?? (agentId && environmentId ? AnthropicManagedHarnessAdapter.layer({ apiKey, agentId, environmentId }) : undefined)
    : kind === "google-managed"
      ? options.googleManaged ?? GoogleManagedHarnessAdapter.layer({ apiKey, retainInteractions: options.retainGoogleInteractions })
      : kind === "openai-managed" ? options.openaiManaged ?? OpenAIManagedHarnessAdapter.layer({ apiKey })
      : options.adapters[kind];
  if (!adapter) return yield* new ProviderUnavailableError();
  return { apiKey, adapter, secrets: [apiKey, ...Object.values(keys)] };
});

const limit = Effect.fnUntraced(function*(project: ProjectRecord, harness: Run["harness"], max: number, prior = 0) {
  if (project.monthlyBudgetNanos === null) return max;
  const remaining = project.monthlyBudgetNanos - project.monthSpendNanos;
  const cap = Math.min(max, prior + remaining);
  const effective = harness === "anthropic-managed" ? Math.floor(cap / 1e7) * 1e7 : cap;
  if (effective <= prior) return yield* new MonthlyBudgetExceededError();
  return effective;
});

// Restore cleanup work, never replay prompts or resume with missing secrets.
export const recover = Effect.fnUntraced(function*(options: Options) {
  const store = yield* ControlPlaneStore;
  for (const handle of yield* store.handles()) {
    const run = yield* store.get(handle.runId);
    if (!run) continue;
    const [project] = yield* store.projects({ slug: run.project });
    const adapter = project && (yield* resolveHarness(options, project, run.harness).pipe(
      Effect.catchTag("ProviderUnavailableError", () => Effect.succeed(undefined))))?.adapter;
    yield* cleanup(store, adapter, handle, true, run.project);
  }
  for (const run of yield* store.list({ status: "running" })) yield* interrupted(store, run.id, run.project);
});

const makeControlPlane = Effect.fnUntraced(function*(options: Options) {
  const store = yield* ControlPlaneStore;
  const blobs = yield* TraceBlobStore;
  const webhooks = yield* WebhookDispatcher;
  const jobs = new Map<string, Job>();
  const sessions = new Map<string, IdleSession>();
  // One coordinator owns this database. Serialize only admission, never execution.
  const admissions = new Map<string, Semaphore.Semaphore>();
  function admission(id: string) {
    let gate = admissions.get(id);
    if (!gate) {
      gate = Semaphore.makeUnsafe(1);
      admissions.set(id, gate);
    }
    return gate.withPermits(1);
  }
  const recheck = Effect.fnUntraced(function*(project: ProjectRecord, token: string) {
    const [current] = yield* store.projects({ digest: hash(token), includeReservations: true });
    if (!current || current.id !== project.id) return yield* new AuthError();
    if (current.status === "suspended") return yield* new ForbiddenError();
    if (current.revision !== project.revision) return yield* new ConflictError({ message: "Project changed, retry" });
    return current;
  });
  const pending = yield* FiberSet.make<void, never>();
  const spawn = yield* FiberSet.runtime(pending)();
  const timers = yield* FiberSet.make<void, never>();
  const schedule = yield* FiberSet.runtime(timers)();
  let closed = false;

  function release(job: Job, interrupt: boolean) {
    const { run, adapter, handle } = job;
    if (!handle) return Effect.void;
    return cleanup(store, adapter, handle, interrupt, run.project).pipe(Effect.asVoid);
  }

  const releaseSession = Effect.fnUntraced(function*({ run, handle }: IdleSession) {
    if (!handle) return;
    const [project] = yield* store.projects({ slug: run.project });
    const adapter = project && Option.getOrUndefined(yield* resolveHarness(options, project, run.harness).pipe(Effect.option))?.adapter;
    yield* cleanup(store, adapter, handle, false, run.project);
  }, Effect.catch(() => Effect.logWarning("Managed cleanup pending")));

  function expire(session: IdleSession, early = false) {
    return admission(session.projectId)(Effect.gen(function*() {
      const id = session.run.id;
      if (sessions.get(id) !== session || (early && sessions.size <= maxIdleSessions)) return;
      sessions.delete(id);
      if (early && session.expiry) yield* Fiber.interrupt(session.expiry);
      yield* releaseSession(session);
    }).pipe(Effect.uninterruptible));
  }

  // A resumed session leaves the map and returns at the newest position.
  const remember = Effect.fnUntraced(function*(session: IdleSession) {
    sessions.set(session.run.id, session);
    session.expiry = schedule(Effect.sleep("24 hours").pipe(Effect.andThen(expire(session))));
    while (sessions.size > maxIdleSessions) yield* expire(sessions.values().next().value!, true);
  });

  // Serialize project writes with admission. Never combine an old hosted
  // session or vault with a new account, agent or environment.
  const saveProject = (project: ProjectRecord, managedChanged: HostedKind[]) =>
    admission(project.id)(Effect.gen(function*() {
      if (managedChanged.length) {
        const [current] = yield* store.projects({ slug: project.slug });
        if (!current || current.revision !== project.revision) return false;
        const hosted = (job: Job | IdleSession) => job.projectId === project.id && isHostedHarness(job.run.harness) && managedChanged.includes(job.run.harness);
        if ([...jobs.values()].some(hosted)) return yield* new ConflictError({ message: "Managed run is active" });
        for (const session of sessions.values()) {
          if (!hosted(session)) continue;
          sessions.delete(session.run.id);
          if (session.expiry) yield* Fiber.interrupt(session.expiry);
        }
        // Retry durable cleanup under the original identity even when a
        // previous PATCH or restart already removed the in-memory job.
        for (const handle of yield* store.handles(project.slug)) {
          const run = yield* store.get(handle.runId, project.slug);
          if (!run || !isHostedHarness(run.harness) || !managedChanged.includes(run.harness)) continue;
          const adapter = Option.getOrUndefined(yield* resolveHarness(options, current, run.harness).pipe(Effect.option))?.adapter;
          if (!(yield* cleanup(store, adapter, handle, run.status !== "completed", run.project))) {
            return yield* new ConflictError({ message: "Managed cleanup pending" });
          }
        }
      }
      return yield* store.saveProject(project);
    }).pipe(Effect.uninterruptible));

  const execute = Effect.fnUntraced(function*(job: Job) {
    const { run, config, secrets, adapter, hook } = job;
    const { id: runId, harness, model, maxUsdNanos } = run;
    const { maxUsd, softWarnUsd } = config.budget;
    const start = performance.now();
    const first = run.lastSeq === 0;
    const base = run.usage;
    let warned = base.costUsdNanos / 1e9 >= softWarnUsd;
    const halt = yield* Deferred.make<never, BudgetExceededError | StorageError>();
    const notify = (type: Notification["type"]) =>
      hook?.({ type, runId, status: run.status, costUsdNanos: run.usage.costUsdNanos });

    // A single writer drains immutable snapshots, including late TERM usage.
    const writes = yield* Queue.unbounded<{ snapshot: Run; event: NormalizedRunEvent } | null>();
    const writer = yield* Effect.forkChild(Effect.gen(function*() {
      while (true) {
        const next = yield* Queue.take(writes);
        if (!next) return;
        yield* store.append(next.snapshot, next.event);
      }
    }).pipe(Effect.onError(() => Deferred.fail(halt, new StorageError()))));

    function append(body: EventBody) {
      const event = { ...body, runId, ts: new Date().toISOString(), seq: ++run.lastSeq };
      Queue.offerUnsafe(writes, { snapshot: { ...run }, event });
    }

    function update(usage: Usage) {
      const next = cumulative(harness !== "anthropic-managed" ? base : emptyUsage(), usage);
      if (next.costUsdNanos < run.usage.costUsdNanos) throw new Error("Usage regressed");
      if (next.costUsdNanos !== run.usage.costUsdNanos) {
        run.usage = next;
        append({ type: "usage", usage: next });
      }
      const { costUsdNanos } = next;
      if (!warned && costUsdNanos / 1e9 >= softWarnUsd) {
        warned = true;
        append({ type: "budget.warning", costUsdNanos, thresholdUsd: softWarnUsd });
        notify("budget.warning");
      }
      if (costUsdNanos >= maxUsdNanos) {
        Deferred.doneUnsafe(halt, Effect.fail(new BudgetExceededError()));
      }
    }

    function observe(event: NormalizedRunEvent) {
      switch (event.type) {
        case "usage": return update(event.usage);
        case "budget.exceeded": Deferred.doneUnsafe(halt, Effect.fail(new BudgetExceededError())); return;
        case "budget.warning":
        case "run.started":
        case "run.completed": return;
        case "error": run.errorMessage = mask(event.message, secrets); return;
        case "tool.started": run.toolCalls++; break;
        case "text":
          if (event.parentCallId === undefined) {
            const previous = harness === "agy" ? run.finalText ?? "" : "";
            run.finalText = mask(previous + event.text, secrets);
          }
          break;
      }
      append(sanitize(event, secrets));
    }

    if (first) yield* store.append(run, { type: "run.started", harness, model, runId, seq: ++run.lastSeq, ts: run.startedAt });
    const prior = harness !== "anthropic-managed" ? base.costUsdNanos : 0;
    function saveHandle(handle: CleanupHandle) {
      return store.saveHandle(handle, run.project).pipe(Effect.tap(() => Effect.sync(() => {
        job.handle = handle;
        if (handle.session) run.externalSessionId = handle.session;
      })));
    }
    const context: RunContext = {
      config: { ...config, budget: {
        ...config.budget, maxUsd: (maxUsdNanos - prior) / 1e9,
        softWarnUsd: Math.max(1, Math.round(softWarnUsd * 1e9) - prior) / 1e9,
      } },
      environment: job.environment, secrets, apiKey: job.apiKey,
      session: job.handle ? { ...job.handle, id: job.handle.session, usage: base } : undefined,
      onSessionClosed: () => store.removeHandle(runId, run.project).pipe(
        Effect.tap(() => Effect.sync(() => { delete job.handle; }))),
      onVault: vault => saveHandle({ runId, session: "", vault }),
      onSession: (session, vault, google, openai) => saveHandle({ runId, session, vault, google, openai }),
      trace(raw) { job.trace.append(raw, secrets); },
    };
    const turn = runHarness(context, observe).pipe(
      Effect.provide(adapter),
      Effect.timeout(config.budget.timeoutMs),
      Effect.catchTag("TimeoutError", () => Effect.fail(new RunTimeoutError())),
      Effect.raceFirst(Deferred.await(halt)),
    );

    // Only the harness is interruptible by cancel. Its parent owns persistence.
    job.worker = yield* Effect.forkChild(job.cancelled || closed ? Effect.interrupt : turn);
    const exit = yield* Fiber.await(job.worker);
    job.finalizing = true;
    delete job.worker;
    let outcome: Outcome;
    if (Exit.isSuccess(exit)) {
      update(exit.value.usage);
      outcome = exit.value.outcome;
    } else {
      const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      if (error?._tag === "RunTimeoutError") outcome = "timeout";
      else if (error?._tag === "BudgetExceededError") outcome = "budget.exceeded";
      else if (error?._tag === "RunCancelledError" || Cause.hasInterrupts(exit.cause)) outcome = "cancelled";
      else { outcome = "failed"; run.errorMessage = "Harness failed"; }
    }
    if (job.cancelled) outcome = "cancelled";
    if (run.usage.costUsdNanos >= maxUsdNanos) outcome = "budget.exceeded";
    run.durationMs += Math.round(performance.now() - start);
    const managedClosed = !!job.handle && outcome !== "completed";
    if (managedClosed) yield* release(job, true);
    const saved = yield* Effect.isSuccess(Effect.gen(function*() {
      const previous = first ? undefined : yield* blobs.get(run.traceBlobKey);
      const current = job.trace.gzip();
      yield* blobs.put(run.traceBlobKey, previous ? Buffer.concat([previous, current]) : current, secrets);
      job.trace = new TraceBuffer();
    }));
    if (!saved) {
      outcome = "failed";
      run.errorMessage = "Trace storage failed";
    }
    // A rotated key will no longer be on the next turn's redaction list.
    let continuation: Uint8Array | undefined;
    if (outcome === "completed") {
      const prompt = maskKnownSecrets(config.prompt, secrets);
      continuation = yield* seal(options.encryptionKey, runId, "continuation", JSON.stringify({ ...config, prompt }));
    }
    run.completedAt = new Date().toISOString();
    const status = outcome === "budget.exceeded" ? "budget_exceeded" : outcome === "timeout" ? "failed" : outcome;
    if (status === "budget_exceeded") {
      append({ type: "budget.exceeded", costUsdNanos: run.usage.costUsdNanos, thresholdUsd: maxUsd });
    }
    if (status === "failed") {
      run.errorMessage ??= outcome === "timeout" ? "Run timed out" : "Run failed";
      append({ type: "error", message: run.errorMessage });
    }
    run.status = status;
    append({ type: "run.completed", runId, outcome, durationMs: run.durationMs, usage: run.usage });
    Queue.offerUnsafe(writes, null);
    yield* Fiber.join(writer);
    jobs.delete(runId);
    context.apiKey = job.apiKey = "";
    secrets.length = 0;
    context.config = job.config = { ...config, prompt: "", mcpServers: [] };
    if (run.status === "budget_exceeded") notify("budget.exceeded");
    notify(run.status === "failed" ? "run.failed" : "run.completed");
    if (continuation && !closed) {
      yield* remember({ projectId: job.projectId, run, handle: job.handle, continuation });
    } else if (!managedClosed) yield* release(job, false);
  });

  // Reserve synchronously across project gates before the first durable write.
  // Transfer ownership to the worker only after publication succeeds.
  const limits = options.limits ?? capacity({});
  const slots = new Map<symbol, string>();
  const launch = Effect.fnUntraced(function*(job: Job, publish: Effect.Effect<void, StorageError>) {
    if (slots.size >= limits.turns || [...slots.values()].filter(id => id === job.projectId).length >= limits.project) {
      return yield* new CapacityError();
    }
    const slot = Symbol();
    const free = Effect.sync(() => { slots.delete(slot); });
    slots.set(slot, job.projectId);
    yield* publish.pipe(Effect.onError(() => free));
    jobs.set(job.run.id, job);
    spawn(execute(job).pipe(Effect.catchCause(() => Effect.gen(function*() {
      jobs.delete(job.run.id);
      yield* interrupted(store, job.run.id, job.run.project).pipe(Effect.ignore);
      yield* release(job, true);
      yield* Effect.logWarning("Run persistence failed");
    })), Effect.ensuring(free)));
  }, Effect.uninterruptible);

  const prepare = Effect.fnUntraced(function*(project: ProjectRecord, token: string,
    input: Pick<RunConfig, "harness" | "mcpServers"> & { webhookUrl?: string }) {
    const { apiKey, adapter, secrets } = yield* resolveHarness(options, project, input.harness);
    const secret = project.webhookSecretEnc
      ? yield* open(options.encryptionKey, project.id, "webhook_secret", project.webhookSecretEnc) : undefined;
    secrets.push(token, options.adminToken ?? "", secret ?? "",
      ...input.mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})]));
    const url = input.webhookUrl ?? project.webhookUrl;
    let hook: Job["hook"];
    if (url) {
      if (!secret) return yield* new ValidationError({ message: "Webhook signing unavailable" });
      const target = yield* webhooks.destination(url, options.allowLocalWebhooks);
      hook = event => spawn(Effect.gen(function*() {
        // Recheck revocation and signing-key rotation even for in-flight turns.
        const [current] = yield* store.projects({ slug: project.slug });
        if (!current?.webhookSecretEnc || current.webhookUrl !== project.webhookUrl) return;
        const signingKey = yield* open(options.encryptionKey, current.id, "webhook_secret", current.webhookSecretEnc);
        yield* webhooks.deliver(target, signingKey, event);
      }).pipe(Effect.catch(() => Effect.logWarning("Webhook delivery exhausted"))));
    }
    return { apiKey, adapter, secrets, hook };
  });

  const start = Effect.fnUntraced(function*(project: ProjectRecord, token: string, body: unknown) {
    const input = yield* decodeCreate(body);
    const { harness, model, mcpServers, prompt, evalGroupId } = input;
    if (project.status === "suspended") return yield* new ForbiddenError();
    if (project.monthlyBudgetNanos !== null && project.monthSpendNanos >= project.monthlyBudgetNanos) {
      return yield* new MonthlyBudgetExceededError();
    }
    yield* validateInput(input, project, options.allowLocalWebhooks);
    const ready = yield* prepare(project, token, input);
    const { secrets } = ready;
    if (evalGroupId && mask(evalGroupId, secrets) !== evalGroupId) {
      return yield* new ValidationError({ message: "Invalid eval group" });
    }
    return yield* admission(project.id)(Effect.gen(function*() {
      const current = yield* recheck(project, token);
      const environment = yield* requireEnvironment(current.defaultProfile, options.runnerAvailable, current.slug);
      if (harness === "openai-managed") yield* openaiPolicy(environment, mcpServers);
      if (harness === "google-managed") yield* googlePolicy(environment.allowShell, mcpServers);
      const maxUsdNanos = yield* limit(current, harness, Math.round(input.budget.maxUsd * 1e9));
      const maxUsd = maxUsdNanos / 1e9;
      const budget = { ...input.budget, maxUsd, softWarnUsd: Math.min(input.budget.softWarnUsd, maxUsd) };
      const now = new Date().toISOString();
      const id = randomUUID();
      const profile = input.profile ?? project.defaultProfile;
      const run: Run = {
        id, project: project.slug, status: "running", model, harness, profile, evalGroupId,
        metadata: redact(input.metadata, secrets) as Run["metadata"], usage: emptyUsage(),
        maxUsdNanos, traceBlobKey: project.slug + "/" + id + "/raw.ndjson.gz",
        startedAt: now, createdAt: now, durationMs: 0, lastSeq: 0, toolCalls: 0,
      };
      const config = { runId: id, harness, model, containerProfile: profile,
        allowShell: environment.allowShell, budget, prompt, mcpServers };
      const job: Job = { run, environment, projectId: project.id, config, ...ready, trace: new TraceBuffer() };
      if (closed) return yield* new UnavailableError({ message: "Shutting down" });
      yield* launch(job, store.create(run));
      return id;
    }));
  });

  const message = Effect.fnUntraced(function*(project: ProjectRecord, token: string, id: string, text: string) {
    if (project.status === "suspended") return yield* new ForbiddenError();
    const session = sessions.get(id);
    if (!session || session.projectId !== project.id || closed) {
      return yield* new ConflictError({ message: "No resumable session" });
    }
    const { run, handle } = session;
    const raw = yield* open(options.encryptionKey, id, "continuation", session.continuation);
    const config = yield* decode(RunContract, JSON.parse(raw));
    if (config.containerProfile !== project.defaultProfile ||
        config.mcpServers.some(server => !project.mcpUrls.includes(server.url))) {
      return yield* new ValidationError({ message: "Invalid request" });
    }
    const ready = yield* prepare(project, token, config);
    yield* admission(project.id)(Effect.gen(function*() {
      const current = yield* recheck(project, token);
      const environment = yield* requireEnvironment(current.defaultProfile, options.runnerAvailable, current.slug);
      if (run.harness === "openai-managed") yield* openaiPolicy(environment, config.mcpServers, config.allowShell);
      if (run.harness === "google-managed") yield* googlePolicy(environment.allowShell, config.mcpServers, config.allowShell);
      const max = yield* limit(current, run.harness, run.maxUsdNanos, run.usage.costUsdNanos);
      if (sessions.get(id) !== session || closed) return yield* new ConflictError({ message: "No resumable session" });
      const next: Run = { ...run, maxUsdNanos: max, lastSeq: run.lastSeq + 1,
        status: "running", startedAt: new Date().toISOString() };
      if (next.startedAt.slice(0, 7) !== run.startedAt.slice(0, 7)) next.monthBaseNanos = run.usage.costUsdNanos;
      delete next.completedAt;
      delete next.finalText;
      const nextConfig = { ...config, allowShell: environment.allowShell, budget: { ...config.budget, maxUsd: max / 1e9,
        softWarnUsd: Math.min(config.budget.softWarnUsd, max / 1e9) },
        prompt: !isHostedHarness(run.harness)
          ? config.prompt + "\n\nAssistant:\n" + (run.finalText ?? "") + "\n\nUser:\n" + text : text };
      const job: Job = { ...ready, config: nextConfig, run: next, projectId: project.id, environment, handle, trace: new TraceBuffer() };
      // Keep the idle session resumable until the reservation is durable.
      yield* launch(job, Effect.gen(function*() {
        yield* store.append(next, { type: "run.started", harness: run.harness, model: run.model,
          runId: id, seq: next.lastSeq, ts: next.startedAt });
        sessions.delete(id);
        if (session.expiry) yield* Fiber.interrupt(session.expiry);
      }));
    }));
  }, Effect.uninterruptible);

  function stop(job: Job) {
    job.cancelled = true;
    if (job.worker) spawn(Fiber.interrupt(job.worker));
  }

  const cancel = Effect.fnUntraced(function*(id: string) {
    const job = jobs.get(id);
    if (!job || job.finalizing) return yield* new ConflictError({ message: "Run is not active" });
    stop(job);
  });

  const trace = Effect.fnUntraced(function*(run: Run) {
    const job = jobs.get(run.id);
    const fresh = job?.trace;
    const old = yield* blobs.get(run.traceBlobKey);
    if (job && job.trace !== fresh) return (yield* blobs.get(run.traceBlobKey)) ?? gzipSync("");
    if (!fresh?.length) return old ?? gzipSync("");
    return Buffer.concat([old ?? Buffer.alloc(0), fresh.gzip()]);
  });

  yield* Effect.addFinalizer(() => Effect.gen(function*() {
    closed = true;
    for (const job of jobs.values()) if (!job.finalizing) stop(job);
    yield* FiberSet.clear(timers);
    yield* FiberSet.awaitEmpty(pending);
    yield* Effect.forEach(sessions.values(), releaseSession, { concurrency: "unbounded" });
    sessions.clear();
  }));

  return { start, cancel, message, trace, saveProject, idle: FiberSet.awaitEmpty(pending), active: (id: string) => jobs.has(id) };
});

export class ControlPlane extends Context.Service<ControlPlane, Effect.Success<ReturnType<typeof makeControlPlane>>>()(
  "agent-plane/ControlPlane",
) {
  static layer(options: Options) { return Layer.effect(ControlPlane, makeControlPlane(options)); }
}
