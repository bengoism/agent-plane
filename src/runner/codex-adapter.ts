import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RunContract, type EventBody, type Outcome, type Tokens, type Usage } from "../contracts/index.ts";
import { codexParser } from "./codex-jsonl.ts";
import type { Emit, HarnessAdapter, RunContext } from "./harness.ts";
import { startMcpProxy } from "./mcp-proxy.ts";
import { addUsage, emptyUsage, startMeter } from "./meter.ts";
import { execute } from "./process.ts";
import { mask, redact } from "./redact.ts";

export class CodexHarnessAdapter implements HarnessAdapter {
  readonly kind = "codex";
  private readonly executable: string;

  constructor(executable = "codex") {
    this.executable = executable;
  }

  async run(ctx: RunContext, emit: Emit) {
    const parsed = RunContract.safeParse(ctx.config);
    if (!parsed.success || parsed.data.harness !== this.kind || parsed.data.model !== "gpt-6.3-astra") {
      throw new Error("Invalid Codex run");
    }
    const { runId, model, prompt, mcpServers, budget } = parsed.data;
    const secrets = mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})]);
    secrets.push(...ctx.secrets ?? []);
    const start = performance.now();
    const controller = new AbortController();
    const { signal } = controller;
    let seq = 0;
    let outcome: Outcome = "completed";
    let warned = false;
    let usage = emptyUsage();
    let turn: Tokens | undefined;
    let finished = false;

    function stop(reason: Outcome) {
      if (signal.aborted) return;
      outcome = reason;
      controller.abort();
    }
    function send(body: EventBody) {
      if (finished) return;
      const clean = Object.fromEntries(Object.entries(body).map(([k, v]) =>
        [k, typeof v === "string" && ["message", "text", "path", "tool", "server", "callId"].includes(k)
          ? mask(v, secrets).slice(0, k === "text" ? undefined : 4096) : v])) as EventBody;
      try {
        emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...clean });
      } catch {
        stop("failed");
        return;
      }
      if (body.type === "error") stop(body.message === "budget reached" ? "budget.exceeded" : "failed");
    }
    function update(next: Usage) {
      usage = next;
      send({ type: "usage", usage });
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      if (costUsdNanos / 1e9 >= budget.maxUsd) stop("budget.exceeded");
    }
    const parse = codexParser(send, total => {
      if (turn) throw new Error("Unexpected second turn");
      turn = total;
      // A single exec turn may contain many model requests. Only use the
      // aggregate directly when every request necessarily fits the low tier.
      if (total.inputTokens <= 272_000) update(addUsage(model, emptyUsage(), total));
    }, ctx.trace ? value => JSON.stringify(redact(value, secrets)).slice(0, 4096) : undefined);

    const cancel = () => stop("cancelled");
    const timeout = setTimeout(() => stop("timeout"), budget.timeoutMs);
    ctx.signal.addEventListener("abort", cancel, { once: true });
    const proxies: { close(): Promise<void> }[] = [];
    const closing: Promise<void>[] = [];
    function closeProxies() {
      for (const endpoint of proxies.splice(0)) closing.push(endpoint.close());
    }
    signal.addEventListener("abort", closeProxies, { once: true });
    let meter: Awaited<ReturnType<typeof startMeter>> | undefined;
    let home: string | undefined;
    try {
      send({ type: "run.started", harness: this.kind, model });
      if (ctx.signal.aborted) cancel();
      signal.throwIfAborted();
      home = await mkdtemp(join(tmpdir(), "agent-plane-"));
      // Reuse only the CLI login. No user config, project files or inherited MCP env.
      const login = resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
      await symlink(login, join(home, "auth.json"));
      meter = await startMeter(delta => {
        if (!turn || turn.inputTokens > 272_000) update(addUsage(model, usage, delta));
      }, () => stop("failed"));
      secrets.push(meter.url);
      // The loopback URLs are capabilities. Never put them on the command line.
      const settings = ['otel.exporter={otlp-http={endpoint="' + meter.url + '",protocol="json"}}'];
      const args = [
        "exec", "--json", "-m", model, "--ephemeral", "--skip-git-repo-check", "--strict-config",
        "--sandbox", "read-only", "--disable", "shell_tool", "--disable", "multi_agent",
        "--disable", "plugins", "--disable", "apps", "-c", 'web_search="disabled"',
        "-c", 'approval_policy="never"', "-c", 'model_reasoning_effort="low"',
      ];
      // Defense in depth for small runs. Charge every input as a cache write
      // and every output at 4x in the CLI's own per-response token guard.
      const limit = Math.floor(budget.maxUsd * 100_000);
      if (limit >= 2 && limit <= 272_000) {
        args.push("-c", "suppress_unstable_features_warning=true", "-c",
          "features.rollout_budget={enabled=true,limit_tokens=" + limit +
          ",prefill_token_weight=1.0,sampling_token_weight=4.0,reminder_at_remaining_tokens=[1]}");
      }
      for (const server of mcpServers) {
        signal.throwIfAborted();
        const proxy = await startMcpProxy(server, send);
        proxies.push(proxy);
        secrets.push(proxy.url);
        settings.push('mcp_servers.' + server.name + '={url="' + proxy.url + '",required=true}');
      }
      await writeFile(join(home, "config.toml"), settings.join("\n"), { flag: "wx", mode: 0o600 });
      await execute(this.executable, [...args, "-"], home, prompt, signal, line => {
        if (ctx.trace) ctx.trace(redact(JSON.parse(line), secrets));
        parse(line);
      });
      if (!turn || turn.inputTokens !== usage.inputTokens || turn.outputTokens !== usage.outputTokens ||
          turn.cachedInputTokens !== usage.cachedInputTokens || turn.cacheWriteInputTokens !== usage.cacheWriteInputTokens) {
        throw new Error("Unreconciled usage");
      }
    } catch {
      if (!signal.aborted) send({ type: "error", message: "Codex failed or usage could not be verified" });
    } finally {
      clearTimeout(timeout);
      ctx.signal.removeEventListener("abort", cancel);
      closeProxies();
      // Accept final usage flushed during TERM, after revoking MCP access.
      await Promise.all([...closing, meter?.close()]);
      if (home) await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
    const summary = { runId, outcome: outcome as Outcome, durationMs: Math.round(performance.now() - start), usage };
    if (summary.outcome === "budget.exceeded") {
      send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    }
    send({ type: "run.completed", ...summary });
    finished = true;
    return summary;
  }
}
