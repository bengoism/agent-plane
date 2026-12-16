import { constants, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Deferred, Effect, Exit, Layer, Schema as S, Scope } from "effect";
import { BudgetExceededError, HarnessError, ValidationError } from "../errors.ts";
import { decode, RunContract, type EventBody, type Outcome, type Tokens, type Usage } from "../contracts/index.ts";
import { codexParser } from "./codex-jsonl.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type RunContext } from "./harness.ts";
import { startMcpProxy } from "./mcp-proxy.ts";
import { addUsage, emptyUsage, reconcileCodexUsage, startMeter } from "./meter.ts";
import { turnDirectories } from "./workspace.ts";
import { execute } from "./process.ts";
import { mask, redact } from "./redact.ts";

const io = <A>(task: (signal: AbortSignal) => Promise<A>) => Effect.uninterruptible(
  Effect.tryPromise({ try: task, catch: () => new HarnessError() }),
);

const credential = S.optionalKey(S.NullOr(S.String));
const login = S.decodeUnknownSync(S.fromJsonString(S.Struct({
  OPENAI_API_KEY: credential,
  tokens: S.optionalKey(S.NullOr(S.Struct({
    access_token: credential, refresh_token: credential, id_token: credential, account_id: credential,
  }))),
})));

type ShellSandbox = "workspace-write" | "danger-full-access";

export class CodexHarnessAdapter implements HarnessAdapter {
  readonly kind = "codex";
  private readonly executable: string;
  private readonly shellSandbox: ShellSandbox;

  constructor(executable = "codex", shellSandbox: ShellSandbox = "workspace-write") {
    this.shellSandbox = shellSandbox;
    this.executable = executable;
  }

  static layer(executable?: string, shellSandbox?: ShellSandbox) {
    return Layer.succeed(Harness, new CodexHarnessAdapter(executable, shellSandbox));
  }

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, model, prompt, mcpServers, budget, harness, allowShell = false } = yield* decode(RunContract, ctx.config);
    if (harness !== this.kind || model !== "gpt-6.3-astra") {
      return yield* new ValidationError({ message: "Invalid request" });
    }
    const secrets = mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})]);
    secrets.push(ctx.apiKey ?? process.env.CODEX_API_KEY ?? "", ...ctx.secrets ?? []);
    const start = performance.now();
    const stopped = yield* Deferred.make<never, HarnessError | BudgetExceededError>();
    let seq = 0;
    const { executable, shellSandbox } = this;
    let warned = false;
    let measured = emptyUsage();
    let usage = measured;
    let turn: Tokens | undefined;
    let finished = false;

    function stop(reason: "failed" | "budget.exceeded") {
      Deferred.doneUnsafe(stopped, Effect.fail(reason === "failed" ? new HarnessError() : new BudgetExceededError()));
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
      if (next === usage) return;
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
      // Check small turns immediately. For larger turns wait for the final
      // OTLP flush before estimating a residual at the long-context rate.
      if (total.inputTokens <= 272_000) update(reconcileCodexUsage(model, measured, total));
    }, ctx.trace ? value => JSON.stringify(redact(value, secrets)).slice(0, 4096) : undefined);

    send({ type: "run.started", harness, model });
    const work = Effect.gen(function*() {
      const directories = yield* turnDirectories(allowShell);
      const { home } = directories;
      // Reuse only the CLI login. No user config, project files or inherited MCP env.
      if (!ctx.apiKey && !process.env.CODEX_API_KEY) yield* io(async signal => {
        const path = resolve(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
        const data = await readFile(path, {
          encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, signal,
        });
        const { OPENAI_API_KEY, tokens } = login(data);
        for (const value of [OPENAI_API_KEY, ...Object.values(tokens ?? {})]) if (value) secrets.push(value);
        await writeFile(join(home, "auth.json"), data, { flag: "wx", mode: 0o600, signal });
      });
      const meter = yield* startMeter(delta => {
        measured = addUsage(model, measured, delta);
        update(turn && turn.inputTokens <= 272_000 ? reconcileCodexUsage(model, measured, turn) : measured);
      }, () => stop("failed"));
      secrets.push(meter.url);
      // The loopback URLs are capabilities. Never put them on the command line.
      const settings = ['otel.exporter={otlp-http={endpoint="' + meter.url + '",protocol="json"}}'];
      const args = [
        "exec", "--json", "-m", model, "--ephemeral", "--skip-git-repo-check", "--strict-config",
        "--sandbox", ...(allowShell ? [shellSandbox] : ["read-only", "--disable", "shell_tool"]),
        "--disable", "multi_agent",
        "--disable", "plugins", "--disable", "apps", "-c", 'web_search="disabled"',
        "-c", 'approval_policy="never"', "-c", allowShell ? 'model_reasoning_effort="high"' : 'model_reasoning_effort="low"',
      ];
      // Defense in depth for small runs. Charge every input as a cache write
      // and every output at 4x in the CLI's own per-response token guard.
      const limit = Math.floor(budget.maxUsd * 100_000);
      if (limit >= 2 && limit <= 272_000) {
        args.push("-c", "suppress_unstable_features_warning=true", "-c",
          "features.rollout_budget={enabled=true,limit_tokens=" + limit +
          ",prefill_token_weight=1.0,sampling_token_weight=4.0,reminder_at_remaining_tokens=[1]}");
      }
      const proxies = yield* Scope.fork(yield* Effect.scope);
      for (const server of mcpServers) {
        const proxy = yield* startMcpProxy(server, send).pipe(Scope.provide(proxies));
        secrets.push(proxy.url);
        settings.push('mcp_servers.' + server.name + '={url="' + proxy.url + '",required=true}');
      }
      yield* io(signal => writeFile(join(home, "config.toml"), settings.join("\n"), { flag: "wx", mode: 0o600, signal }));
      const env = { ...directories.env, CODEX_API_KEY: ctx.apiKey ?? process.env.CODEX_API_KEY,
        CODEX_HOME: home, OTEL_BLRP_SCHEDULE_DELAY: "50" };
      yield* execute(executable, [...args, "-"], { ...directories, env }, prompt, Scope.close(proxies, Exit.void), line => {
        if (ctx.trace) ctx.trace(redact(JSON.parse(line), secrets));
        parse(line);
      });
      const total = turn;
      if (!total) return yield* new HarnessError();
      if (total.inputTokens > 272_000) {
        update(yield* Effect.try({
          try: () => reconcileCodexUsage(model, measured, total),
          catch: () => new HarnessError(),
        }));
      }
      if (Deferred.isDoneUnsafe(stopped)) return yield* Deferred.await(stopped);
    });
    // Settle the stop reason before waiting for TERM and the final OTLP flush.
    const stopReason = withDeadline(Deferred.await(stopped), ctx);
    const outcome: Outcome = yield* Effect.raceFirst(stopReason, Effect.scoped(work)).pipe(
      Effect.as("completed" as const),
      Effect.catchTags({
        RunCancelledError: () => Effect.succeed("cancelled" as const),
        RunTimeoutError: () => Effect.succeed("timeout" as const),
        BudgetExceededError: () => Effect.succeed("budget.exceeded" as const),
      }),
      Effect.catch(() => {
        if (!Deferred.isDoneUnsafe(stopped)) send({ type: "error", message: "Codex failed or usage could not be verified" });
        return Effect.succeed("failed" as const);
      }),
    );
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    if (summary.outcome === "budget.exceeded") {
      send({ type: "budget.exceeded", costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    }
    send({ type: "run.completed", ...summary });
    finished = true;
    return summary;
  });
}
