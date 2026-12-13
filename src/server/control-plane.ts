import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { EventBody, NormalizedRunEvent, Outcome, RunConfig, Usage } from "../contracts/index.ts";
import { emptyUsage } from "../runner/meter.ts";
import { mask, redact } from "../runner/redact.ts";
import type { HarnessAdapter } from "../runner/harness.ts";
import type { Run } from "../storage/index.ts";
import { ApiError, create, validateInput, type Options, type Project } from "./config.ts";
import { deliver, destination, type Notification } from "./webhooks.ts";

interface Job {
  run: Run;
  config: RunConfig;
  adapter: HarnessAdapter;
  secrets: string[];
  vault?: string;
  hook?: (event: Notification) => void;
  active?: AbortController;
  finalizing?: boolean;
  expiry?: NodeJS.Timeout;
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

async function interrupted(options: Options, id: string) {
  const run = await options.store.get(id);
  if (!run || run.status !== "running") return;
  run.status = "failed";
  run.errorMessage = "Run interrupted";
  run.completedAt = new Date().toISOString();
  await options.store.append(run, { type: "run.completed", seq: ++run.lastSeq, ts: run.completedAt,
    runId: run.id, usage: run.usage, outcome: "failed", durationMs: run.durationMs });
}

// The local server owns this store exclusively. Restore cleanup work, never
// replay prompts or attempt to resume a turn with missing in-memory secrets.
export async function recover(options: Options) {
  for (const handle of await options.store.handles()) {
    const run = await options.store.get(handle.runId);
    if (!run) continue;
    const adapter = options.projects.find(p => p.slug === run.project)?.adapters[run.harness];
    try {
      if (!adapter?.closeSession) throw new Error("Missing adapter");
      await adapter.closeSession(handle.session, handle.vault, true);
      await options.store.removeHandle(run.id);
    } catch { console.warn("Managed cleanup pending for run", run.id); }
  }
  for (const run of await options.store.list({ status: "running" })) await interrupted(options, run.id);
}

export class ControlPlane {
  private options: Options;
  private jobs = new Map<string, Job>();
  private pending = new Set<Promise<unknown>>();
  private closed = false;
  constructor(options: Options) { this.options = options; }

  private track(task: Promise<unknown>) {
    this.pending.add(task);
    task.catch(() => console.warn("Background task failed")).finally(() => this.pending.delete(task));
  }

  async start(project: Project, token: string, body: unknown) {
    const input = create.parse(body);
    const { harness, model, mcpServers, budget, prompt, evalGroupId } = input;
    const adapter = project.adapters[harness];
    if (!adapter) throw new ApiError(503, "Harness unavailable");
    const secrets = [token, this.options.adminToken, project.webhookSecret,
      ...mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])].filter((s): s is string => !!s);
    validateInput(input, project, secrets);
    const url = input.webhookUrl ?? project.webhookUrl;
    let hook: Job["hook"];
    if (url) {
      const secret = project.webhookSecret;
      if (!secret) throw new ApiError(400, "Webhook signing unavailable");
      const target = await destination(url, this.options.allowLocalWebhooks)
        .catch(() => { throw new ApiError(400, "Invalid webhook destination"); });
      hook = event => this.track(deliver(target, secret, event).then(ok => {
        if (!ok) console.warn("Webhook delivery exhausted");
      }));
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
    const job = { run, config, adapter, secrets, hook, trace: [] };
    if (this.closed) throw new ApiError(503, "Shutting down");
    await this.options.store.create(run);
    this.jobs.set(id, job);
    this.launch(job);
    return id;
  }

  message(id: string, text: string) {
    const job = this.jobs.get(id);
    if (!job || job.active || job.run.status !== "completed" || this.closed) {
      throw new ApiError(409, "No resumable session");
    }
    clearTimeout(job.expiry);
    const { run, config } = job;
    config.prompt = run.harness === "codex"
      ? config.prompt + "\n\nAssistant:\n" + (run.finalText ?? "") + "\n\nUser:\n" + text : text;
    run.status = "running";
    run.startedAt = new Date().toISOString();
    delete run.completedAt;
    delete run.finalText;
    this.launch(job);
  }

  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job?.active || job.finalizing) throw new ApiError(409, "Run is not active");
    job.active.abort();
  }

  private launch(job: Job) {
    const controller = new AbortController();
    job.active = controller;
    job.finalizing = false;
    if (this.closed) controller.abort();
    this.track(this.execute(job, controller).catch(async () => {
      controller.abort();
      try { await interrupted(this.options, job.run.id); }
      finally { await this.expire(job, true); }
      console.warn("Run persistence failed");
    }));
  }

  private async execute(job: Job, controller: AbortController) {
    const { run, config, secrets, adapter, hook } = job;
    const { store, blobs } = this.options;
    const { id: runId, harness, model, maxUsdNanos } = run;
    const { maxUsd, softWarnUsd } = config.budget;
    const start = performance.now();
    const first = run.lastSeq === 0;
    const base = run.usage;
    let warned = base.costUsdNanos / 1e9 >= softWarnUsd;
    let exceeded = false;
    let writes = Promise.resolve();
    let writeFailed = false;
    const notify = (type: Notification["type"]) =>
      hook?.({ type, runId, status: run.status, costUsdNanos: run.usage.costUsdNanos });

    // Adapters emit synchronously. Serialize immutable snapshots for async stores.
    function append(body: EventBody) {
      const event = { ...body, runId, ts: new Date().toISOString(), seq: ++run.lastSeq };
      const snapshot = { ...run };
      writes = writes.then(() => {
        if (!writeFailed) return store.append(snapshot, event);
      }).catch(() => { writeFailed = true; controller.abort(); });
    }

    function update(usage: Usage) {
      const next = cumulative(harness === "codex" ? base : emptyUsage(), usage);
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
        exceeded = true;
        controller.abort();
      }
    }

    function observe(event: NormalizedRunEvent) {
      switch (event.type) {
        case "usage": return update(event.usage);
        case "budget.exceeded": exceeded = true; return;
        case "budget.warning":
        case "run.started":
        case "run.completed": return;
        case "error": run.errorMessage = mask(event.message, secrets); return;
        case "tool.started": run.toolCalls++; break;
        case "text": run.finalText = mask(event.text, secrets); break;
      }
      append(sanitize(event, secrets));
    }

    append({ type: "run.started", harness, model });
    await writes;
    if (writeFailed) throw new Error("Store unavailable");
    let outcome: Outcome = "failed";
    const timeout = setTimeout(() => controller.abort("timeout"), config.budget.timeoutMs);
    try {
      const prior = harness === "codex" ? base.costUsdNanos : 0;
      const summary = await adapter.run({
        config: { ...config, budget: {
          ...config.budget, maxUsd: (maxUsdNanos - prior) / 1e9,
          softWarnUsd: Math.max(1, Math.round(softWarnUsd * 1e9) - prior) / 1e9,
        } },
        secrets, signal: controller.signal,
        session: run.externalSessionId ? { id: run.externalSessionId, vault: job.vault, usage: base } : undefined,
        async onVault(vault) {
          await store.saveHandle({ runId, session: "", vault });
          job.vault = vault;
        },
        async onSession(id, vault) {
          await store.saveHandle({ runId, session: id, vault });
          run.externalSessionId = id;
          job.vault = vault;
        },
        trace(raw) { job.trace.push(JSON.stringify(redact(raw, secrets)) + "\n"); },
      }, observe);
      update(summary.usage);
      outcome = summary.outcome;
    } catch {
      run.errorMessage = "Harness failed";
    } finally {
      clearTimeout(timeout);
    }
    job.finalizing = true;
    if (controller.signal.aborted) outcome = controller.signal.reason === "timeout" ? "timeout" : "cancelled";
    if (exceeded) outcome = "budget.exceeded";
    run.durationMs += Math.round(performance.now() - start);
    const managedClosed = !!(job.vault || run.externalSessionId) && outcome !== "completed";
    if (managedClosed) await this.cleanup(job, true);
    try {
      const previous = first ? undefined : await blobs.get(run.traceBlobKey);
      const current = gzipSync(job.trace.join(""));
      await blobs.put(run.traceBlobKey, previous ? Buffer.concat([previous, current]) : current);
      job.trace = [];
    } catch {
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
    await writes;
    if (writeFailed) throw new Error("Store unavailable");
    delete job.active;
    if (run.status === "budget_exceeded") notify("budget.exceeded");
    notify(run.status === "failed" ? "run.failed" : "run.completed");
    if (run.status === "completed" && !this.closed) {
      job.expiry = setTimeout(() => this.track(this.expire(job)), 14 * 86400_000).unref();
    } else {
      this.jobs.delete(runId);
      if (!managedClosed) await this.cleanup(job, false);
    }
  }

  private async cleanup(job: Job, interrupt: boolean) {
    if ((!job.run.externalSessionId && !job.vault) || !job.adapter.closeSession) return;
    try {
      await job.adapter.closeSession(job.run.externalSessionId ?? "", job.vault, interrupt);
      await this.options.store.removeHandle(job.run.id);
    } catch { console.warn("Managed cleanup pending for run", job.run.id); }
  }

  private async expire(job: Job, interrupt = false) {
    this.jobs.delete(job.run.id);
    clearTimeout(job.expiry);
    await this.cleanup(job, interrupt);
  }

  active(id: string) { return !!this.jobs.get(id)?.active; }

  async trace(run: Run) {
    const job = this.jobs.get(run.id);
    const fresh = job?.trace;
    const old = await this.options.blobs.get(run.traceBlobKey);
    if (job && job.trace !== fresh) return this.options.blobs.get(run.traceBlobKey).then(data => data ?? gzipSync(""));
    if (!fresh?.length) return old ?? gzipSync("");
    return Buffer.concat([old ?? Buffer.alloc(0), gzipSync(fresh.join(""))]);
  }

  async shutdown() {
    this.closed = true;
    for (const job of this.jobs.values()) {
      if (job.active) job.active.abort();
      else this.track(this.expire(job));
    }
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
