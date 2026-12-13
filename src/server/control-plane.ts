import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Cause, Context, Deferred, Effect, Exit, Fiber, FiberSet, Layer, Option, Queue } from "effect";
import { decode, type EventBody, type NormalizedRunEvent, type Outcome, type RunConfig,
  type RunSummary, type Usage } from "../contracts/index.ts";
import { BudgetExceededError, ConflictError, HarnessError, RunTimeoutError, StorageError,
  UnavailableError, ValidationError } from "../errors.ts";
import { emptyUsage } from "../contracts/usage.ts";
import { mask, redact } from "../runner/redact.ts";
import { Harness, runHarness, type HarnessLayer, type RunError } from "../runner/harness.ts";
import { ControlPlaneStore, TraceBlobStore, type CleanupHandle, type Run } from "../storage/index.ts";
import { create, validateInput, type Options, type Project } from "./config.ts";
import { WebhookDispatcher, type Notification } from "./dispatcher.ts";

interface Job {
  run: Run;
  config: RunConfig;
  adapter: HarnessLayer;
  secrets: string[];
  vault?: string;
  hook?: (event: Notification) => void;
  busy: boolean;
  cancelled?: boolean;
  finalizing?: boolean;
  worker?: Fiber.Fiber<RunSummary, RunError>;
  expiry?: Fiber.Fiber<void>;
  trace: string[];
}

function cumulative(base: Usage, turn: Usage): Usage {
  const total = emptyUsage();
  for (const k of Object.keys(total) as (keyof Usage)[]) {
    total[k] = base[k] + turn[k];
    if (!Number.isSafeInteger(total[k]) || total[k] < 0) throw new Error("Usage overflow");
  }
  return total;
}

function sanitize(event: EventBody, secrets: string[]) {
  const fields = ["tool", "server", "callId", "path", "message", "text", "payload"];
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
    yield* harness.closeSession(session, vault, interrupt);
    yield* store.removeHandle(runId, project);
  });
  return (adapter ? Effect.provide(close, adapter) : Effect.fail(new HarnessError())).pipe(
    Effect.catchCause(() => Effect.logWarning("Managed cleanup pending for run", runId)));
}

// Restore cleanup work, never replay prompts or resume with missing secrets.
export const recover = Effect.fnUntraced(function*(projects: Project[]) {
  const store = yield* ControlPlaneStore;
  for (const handle of yield* store.handles()) {
    const run = yield* store.get(handle.runId);
    if (!run) continue;
    const adapter = projects.find(p => p.slug === run.project)?.adapters[run.harness];
    yield* cleanup(store, adapter, handle, true, run.project);
  }
  for (const run of yield* store.list({ status: "running" })) yield* interrupted(store, run.id, run.project);
});

const makeControlPlane = Effect.fnUntraced(function*(options: Options) {
  const store = yield* ControlPlaneStore;
  const blobs = yield* TraceBlobStore;
  const webhooks = yield* WebhookDispatcher;
  const jobs = new Map<string, Job>();
  const pending = yield* FiberSet.make<void, never>();
  const spawn = yield* FiberSet.runtime(pending)();
  const timers = yield* FiberSet.make<void, never>();
  let closed = false;

  function release(job: Job, interrupt: boolean) {
    const { run, adapter, vault } = job;
    if (!run.externalSessionId && !vault) return Effect.void;
    return cleanup(store, adapter, { runId: run.id, session: run.externalSessionId ?? "", vault }, interrupt, run.project);
  }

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
        case "text": run.finalText = mask(event.text, secrets); break;
      }
      append(sanitize(event, secrets));
    }

    yield* store.append(run, { type: "run.started", harness, model, runId, seq: ++run.lastSeq, ts: run.startedAt });
    const prior = harness !== "anthropic-managed" ? base.costUsdNanos : 0;
    const turn = runHarness({
      config: { ...config, budget: {
        ...config.budget, maxUsd: (maxUsdNanos - prior) / 1e9,
        softWarnUsd: Math.max(1, Math.round(softWarnUsd * 1e9) - prior) / 1e9,
      } },
      secrets,
      session: run.externalSessionId ? { id: run.externalSessionId, vault: job.vault, usage: base } : undefined,
      onVault: vault => store.saveHandle({ runId, session: "", vault }, run.project).pipe(
        Effect.tap(() => Effect.sync(() => { job.vault = vault; }))),
      onSession: (id, vault) => store.saveHandle({ runId, session: id, vault }, run.project).pipe(
        Effect.tap(() => Effect.sync(() => { run.externalSessionId = id; job.vault = vault; }))),
      trace(raw) { job.trace.push(JSON.stringify(redact(raw, secrets)) + "\n"); },
    }, observe).pipe(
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
    const managedClosed = !!(job.vault || run.externalSessionId) && outcome !== "completed";
    if (managedClosed) yield* release(job, true);
    const saved = yield* Effect.isSuccess(Effect.gen(function*() {
      const previous = first ? undefined : yield* blobs.get(run.traceBlobKey);
      const current = gzipSync(job.trace.join(""));
      yield* blobs.put(run.traceBlobKey, previous ? Buffer.concat([previous, current]) : current, secrets);
      job.trace = [];
    }));
    if (!saved) {
      outcome = "failed";
      run.errorMessage = "Trace storage failed";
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
    job.busy = false;
    if (run.status === "budget_exceeded") notify("budget.exceeded");
    notify(run.status === "failed" ? "run.failed" : "run.completed");
    if (run.status === "completed" && !closed) {
      job.expiry = yield* FiberSet.run(timers, Effect.sleep("14 days").pipe(
        Effect.andThen(() => {
          jobs.delete(runId);
          return Effect.uninterruptible(release(job, false));
        })));
    } else {
      jobs.delete(runId);
      if (!managedClosed) yield* release(job, false);
    }
  });

  function launch(job: Job) {
    job.busy = true;
    job.finalizing = false;
    job.cancelled = false;
    spawn(execute(job).pipe(Effect.catchCause(() => Effect.gen(function*() {
      jobs.delete(job.run.id);
      yield* interrupted(store, job.run.id, job.run.project).pipe(Effect.ignore);
      yield* release(job, true);
      yield* Effect.logWarning("Run persistence failed");
    }))));
  }

  const start = Effect.fnUntraced(function*(project: Project, token: string, body: unknown) {
    const input = yield* decode(create, body);
    const { harness, model, mcpServers, budget, prompt, evalGroupId } = input;
    const adapter = project.adapters[harness];
    if (!adapter) return yield* new UnavailableError({ message: "Harness unavailable" });
    const secrets = [token, options.adminToken, project.webhookSecret,
      ...mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])].filter((s): s is string => !!s);
    yield* validateInput(input, project, secrets);
    const url = input.webhookUrl ?? project.webhookUrl;
    let hook: Job["hook"];
    if (url) {
      const secret = project.webhookSecret;
      if (!secret) return yield* new ValidationError({ message: "Webhook signing unavailable" });
      const target = yield* webhooks.destination(url, options.allowLocalWebhooks);
      hook = event => spawn(webhooks.deliver(target, secret, event).pipe(
        Effect.catch(() => Effect.logWarning("Webhook delivery exhausted"))));
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    const profile = input.profile ?? project.defaultProfile;
    const run: Run = {
      id, project: project.slug, status: "running", model, harness, profile, evalGroupId,
      metadata: redact(input.metadata, secrets) as Run["metadata"], usage: emptyUsage(),
      maxUsdNanos: Math.round(budget.maxUsd * 1e9), traceBlobKey: project.slug + "/" + id + "/raw.ndjson.gz",
      startedAt: now, createdAt: now, durationMs: 0, lastSeq: 0, toolCalls: 0,
    };
    const config = { runId: id, harness, model, containerProfile: profile, budget, prompt, mcpServers };
    const job: Job = { run, config, adapter, secrets, hook, trace: [], busy: true };
    if (closed) return yield* new UnavailableError({ message: "Shutting down" });
    yield* Effect.uninterruptible(store.create(run).pipe(Effect.tap(() => Effect.sync(() => {
      jobs.set(id, job);
      launch(job);
    }))));
    return id;
  });

  const message = Effect.fnUntraced(function*(id: string, text: string) {
    const job = jobs.get(id);
    if (!job || job.busy || job.run.status !== "completed" || closed) {
      return yield* new ConflictError({ message: "No resumable session" });
    }
    job.busy = true;
    if (job.expiry) yield* Fiber.interrupt(job.expiry);
    const { run, config } = job;
    job.config = { ...config, prompt: run.harness !== "anthropic-managed"
      ? config.prompt + "\n\nAssistant:\n" + (run.finalText ?? "") + "\n\nUser:\n" + text : text };
    run.status = "running";
    run.startedAt = new Date().toISOString();
    delete run.completedAt;
    delete run.finalText;
    launch(job);
  }, Effect.uninterruptible);

  function stop(job: Job) {
    job.cancelled = true;
    if (job.worker) spawn(Fiber.interrupt(job.worker));
  }

  const cancel = Effect.fnUntraced(function*(id: string) {
    const job = jobs.get(id);
    if (!job?.busy || job.finalizing) return yield* new ConflictError({ message: "Run is not active" });
    stop(job);
  });

  const trace = Effect.fnUntraced(function*(run: Run) {
    const job = jobs.get(run.id);
    const fresh = job?.trace;
    const old = yield* blobs.get(run.traceBlobKey);
    if (job && job.trace !== fresh) return (yield* blobs.get(run.traceBlobKey)) ?? gzipSync("");
    if (!fresh?.length) return old ?? gzipSync("");
    return Buffer.concat([old ?? Buffer.alloc(0), gzipSync(fresh.join(""))]);
  });

  yield* Effect.addFinalizer(() => Effect.gen(function*() {
    closed = true;
    for (const job of jobs.values()) if (job.busy && !job.finalizing) stop(job);
    yield* FiberSet.clear(timers);
    yield* FiberSet.awaitEmpty(pending);
    yield* Effect.forEach(jobs.values(), job => release(job, false), { concurrency: "unbounded" });
    jobs.clear();
  }));

  return { start, cancel, message, trace, idle: FiberSet.awaitEmpty(pending), active: (id: string) => !!jobs.get(id)?.busy };
});

export class ControlPlane extends Context.Service<ControlPlane, Effect.Success<ReturnType<typeof makeControlPlane>>>()(
  "agent-plane/ControlPlane",
) {
  static layer(options: Options) { return Layer.effect(ControlPlane, makeControlPlane(options)); }
}
