import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { RunContract, type EventBody, type Outcome, type Usage } from "../contracts/index.ts";
import type { Emit, HarnessAdapter, RunContext } from "./harness.ts";
import { addUsage, emptyUsage } from "./meter.ts";
import { mask, redact } from "./redact.ts";

const id = z.string().regex(/^[\w-]+$/);
const resource = z.object({ id });
const count = z.int().nonnegative().default(0);
const counters = z.object({
  input_tokens: count, output_tokens: count, cache_read_input_tokens: count,
  cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }).optional(),
});
const event = z.object({
  id, type: z.string(), processed_at: z.iso.datetime({ offset: true }).nullish(),
  input: z.unknown().optional(), content: z.unknown().optional(), usage: z.unknown().optional(),
  name: z.string().optional(), mcp_server_name: z.string().optional(),
  mcp_tool_use_id: id.optional(), tool_use_id: id.optional(), is_error: z.boolean().nullish(),
  session_thread_id: id.nullish(), agent_name: z.string().optional(),
  stop_reason: z.object({ type: z.string() }).nullish(),
});
const page = z.object({ data: z.array(z.unknown()), next_page: z.string().nullish() });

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

  private async request(path: string, signal: AbortSignal, body?: unknown, method = body ? "POST" : "GET", cleanup = false) {
    const response = await (this.options.fetch ?? fetch)("https://api.anthropic.com/v1/" + path, {
      method, signal, redirect: "error", body: JSON.stringify(body),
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
  }

  async closeSession(session: string, vault?: string, interrupt = false) {
    if (session && interrupt) {
      await this.request("sessions/" + id.parse(session) + "/events", AbortSignal.timeout(3000),
        { events: [{ type: "user.interrupt" }] }).catch(() => {});
    }
    const signal = AbortSignal.timeout(5000);
    const cleanup = [];
    if (session) cleanup.push(this.request("sessions/" + id.parse(session) + "/archive", signal, {}, "POST", true));
    if (vault) cleanup.push(this.request("vaults/" + id.parse(vault), signal, undefined, "DELETE", true));
    await Promise.all(cleanup);
  }

  async run(ctx: RunContext, emit: Emit) {
    const { runId, harness, model, mcpServers, budget, prompt } = RunContract.parse(ctx.config);
    const cents = Math.round(budget.maxUsd * 100);
    if (harness !== this.kind || model !== "claude-opus-5-5" || cents / 100 !== budget.maxUsd ||
        mcpServers.some(s => s.headers && Object.keys(s.headers).length)) throw new Error("Invalid managed run");
    const { apiKey, agentId, environmentId, pollMs = 1000 } = this.options;
    const secrets = [apiKey, ...mcpServers.map(s => s.bearerToken), ...ctx.secrets ?? []];
    const start = performance.now();
    const timeout = AbortSignal.timeout(budget.timeoutMs);
    const signal = AbortSignal.any([ctx.signal, timeout]);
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
      const u = counters.parse(raw);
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
    const calls = new Map<string, { tool: string; time: number }>();
    function observe(e: z.infer<typeof event>) {
      const time = e.processed_at ? Date.parse(e.processed_at) : Date.now();
      switch (e.type) {
        case "agent.message": {
          const content = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(e.content);
          const text = content.filter(b => b.type === "text").map(b => b.text).join("\n");
          if (text) send({ type: "text", text: mask(text, secrets) });
          break;
        }
        case "agent.thinking": send({ type: "thought", text: "Thinking" }); break;
        case "agent.tool_use":
        case "agent.mcp_tool_use": {
          const tool = mask(e.name ?? e.type, secrets);
          calls.set(e.id, { tool, time });
          send({ type: "tool.started", callId: e.id, tool, payload: preview(e.input),
            server: e.mcp_server_name && mask(e.mcp_server_name, secrets) });
          break;
        }
        case "agent.tool_result":
        case "agent.mcp_tool_result": {
          const callId = id.parse(e.mcp_tool_use_id ?? e.tool_use_id);
          const call = calls.get(callId);
          send({ type: "tool.completed", callId, tool: call?.tool ?? e.type, ok: !e.is_error, payload: preview(e.content),
            durationMs: call && Math.max(0, time - call.time) });
          break;
        }
        case "session.thread_created":
        case "session.thread_status_idle":
        case "session.thread_status_terminated":
          send({ type: e.type === "session.thread_created" ? "subagent.started" : "subagent.completed",
            tool: mask(e.agent_name ?? "thread", secrets), callId: id.parse(e.session_thread_id) });
          break;
        case "session.status_running": send({ type: "status", state: "running" }); break;
        case "session.status_rescheduled": send({ type: "status", state: "retrying" }); break;
      }
    }

    try {
      send({ type: "run.started", harness, model });
      signal.throwIfAborted();
      if (!session) {
        if (mcpServers.length) {
          vault = resource.parse(await this.request("vaults", signal, { display_name: runId })).id;
          await ctx.onVault?.(vault);
          vaultRegistered = !!ctx.onVault;
          for (const s of mcpServers) {
            await this.request("vaults/" + vault + "/credentials", signal, {
              display_name: s.name, auth: { type: "static_bearer", mcp_server_url: s.url, token: s.bearerToken },
            });
          }
        }
        session = resource.parse(await this.request("sessions", signal, {
          agent: { type: "agent_with_overrides", id: agentId, model: { id: model },
            mcp_servers: mcpServers.map(({ name, url }) => ({ type: "url", name, url })) },
          environment_id: environmentId, vault_ids: vault ? [vault] : [],
          budget: { type: "limit", max_list_cost: { currency: "USD", amount: String(cents) } },
        })).id;
        await ctx.onSession?.(session, vault);
        registered = !!ctx.onSession;
      }
      const path = "sessions/" + id.parse(session);
      const sent = await this.request(path + "/events", signal, {
        events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
      });
      const message = event.parse(page.parse(sent).data[0]);
      // Inclusive watermark plus ID dedup handles overlapping pages and timestamp ties.
      let since = message.processed_at;
      let started = false;
      const seen = new Set<string>();
      let stop: string | undefined;
      while (!stop) {
        const query = new URLSearchParams({ order: "asc" });
        if (since) query.set("created_at[gte]", since);
        do {
          const result = page.parse(await this.request(path + "/events?" + query, signal));
          for (const raw of result.data) {
            const e = event.parse(raw);
            if (e.id === message.id) started = true;
            if (!started || seen.has(e.id)) continue;
            seen.add(e.id);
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
        if (!stop) await delay(pollMs, undefined, { signal });
      }
      if (stop === "budget_reached") {
        outcome = "budget.exceeded";
        if (!signal.aborted) {
          const snapshot = z.object({ usage: counters }).parse(await this.request(path, signal));
          update(snapshot.usage);
        }
      } else {
        const snapshot = z.object({ usage: counters }).parse(await this.request(path, signal));
        trace({ type: "usage.snapshot", usage: snapshot.usage });
        if (update(snapshot.usage)) outcome = "budget.exceeded";
        else if (stop === "end_turn") outcome = "completed";
      }
    } catch {
      if (outcome !== "budget.exceeded") outcome = ctx.signal.aborted ? "cancelled" : timeout.aborted ? "timeout" : "failed";
    } finally {
      if (!registered && !(vaultRegistered && !session)) {
        await this.closeSession(session, vault, outcome !== "completed").catch(() => {
          console.warn("Managed cleanup failed");
        });
      }
    }
    if (outcome === "budget.exceeded") {
      send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    }
    if (outcome === "failed") send({ type: "error", message: "Managed session failed" });
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    send({ type: "run.completed", ...summary });
    return summary;
  }
}
