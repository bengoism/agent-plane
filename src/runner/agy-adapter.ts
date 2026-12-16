import { constants, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Layer, Schema as S, Scope } from "effect";
import { decode, RunContract, type EventBody, type Outcome } from "../contracts/index.ts";
import { isAgyModel } from "../contracts/pricing.ts";
import { emptyUsage } from "../contracts/usage.ts";
import { BudgetExceededError, HarnessError, RunCancelledError, ValidationError } from "../errors.ts";
import { agyParser } from "./agy-jsonl.ts";
import { Harness, withDeadline, type Emit, type HarnessAdapter, type RunContext } from "./harness.ts";
import { startMcpProxy } from "./mcp-proxy.ts";
import { execute } from "./process.ts";
import { mask } from "./redact.ts";
import { turnDirectories } from "./workspace.ts";

const login = S.decodeUnknownSync(S.fromJsonString(S.Struct({
  token: S.Struct({ access_token: S.NonEmptyString, refresh_token: S.optionalKey(S.String) }),
  id_token_email: S.optionalKey(S.String),
})));

// agy ignores failed user hooks. Make the shell emit an explicit decision
// even if the checker fails to load, parse its input or find a server.
const toolPolicy = {
  restricted: { PreToolUse: [{ matcher: "*", hooks: [{
    type: "command",
    command: `if [ "$(node ./allow-tool.cjs)" = allow ]; then echo '{"decision":"allow"}'; else echo '{"decision":"deny","reason":"Disabled by runner policy"}'; fi`,
  }] }] },
};

export class AgyHarnessAdapter implements HarnessAdapter {
  readonly kind = "agy";
  private readonly executable: string;
  private readonly localLogin: boolean;

  constructor(executable = "agy", localLogin = true) {
    this.executable = executable;
    this.localLogin = localLogin;
  }

  static layer(executable?: string, localLogin?: boolean) {
    return Layer.succeed(Harness, new AgyHarnessAdapter(executable, localLogin));
  }

  run = Effect.fnUntraced({ self: this }, function*(ctx: RunContext, emit: Emit) {
    const { runId, model, prompt, mcpServers, budget, harness, allowShell = false } = yield* decode(RunContract, ctx.config);
    if (harness !== this.kind || !isAgyModel(model)) return yield* new ValidationError({ message: "Invalid request" });
    const apiKey = ctx.apiKey ?? process.env.GEMINI_API_KEY;
    const secrets = [apiKey ?? "", ...ctx.secrets ?? [],
      ...mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])];
    const { executable, localLogin } = this;
    const start = performance.now();
    const stopped = yield* Deferred.make<never, HarnessError | BudgetExceededError | RunCancelledError>();
    let seq = 0, warned = false, succeeded = false, failed = false;
    let usage = emptyUsage();

    function send(body: EventBody) {
      if (body.type === "status" && body.state === "mcp") {
        body = { ...body, server: mask(body.server, secrets), tool: body.tool && mask(body.tool, secrets) };
      }
      try {
        emit({ runId, seq: ++seq, ts: new Date().toISOString(), ...body });
      } catch {
        Deferred.doneUnsafe(stopped, Effect.fail(new HarnessError()));
        return;
      }
      if (body.type === "error") {
        failed = true;
        Deferred.doneUnsafe(stopped, Effect.fail(new HarnessError()));
      }
      if (body.type !== "usage") return;
      usage = body.usage;
      const { costUsdNanos } = usage;
      if (!warned && costUsdNanos / 1e9 >= budget.softWarnUsd) {
        warned = true;
        send({ type: "budget.warning", costUsdNanos, thresholdUsd: budget.softWarnUsd });
      }
      if (costUsdNanos / 1e9 >= budget.maxUsd) Deferred.doneUnsafe(stopped, Effect.fail(new BudgetExceededError()));
    }

    send({ type: "run.started", harness, model });
    const work = Effect.scoped(Effect.gen(function*() {
      const directories = yield* turnDirectories(allowShell);
      const { home } = directories;
      const cli = join(home, ".gemini", "antigravity-cli"), config = join(home, ".gemini", "config");
      const proxies = yield* Scope.fork(yield* Effect.scope);
      const servers: Record<string, { serverUrl: string }> = Object.create(null);
      for (const spec of mcpServers) {
        const { url } = yield* startMcpProxy(spec, send).pipe(Scope.provide(proxies));
        secrets.push(url);
        servers[spec.name] = { serverUrl: url };
      }
      yield* Effect.uninterruptible(Effect.tryPromise({
        try: async signal => {
          const options = { flag: "wx", mode: 0o600, signal };
          await mkdir(cli, { recursive: true, mode: 0o700 });
          if (!apiKey) {
            if (!localLogin) throw new HarnessError();
            // Copy only the login. A symlink would allow writes to the original.
            const name = "antigravity-oauth-token";
            const data = await readFile(join(homedir(), ".gemini", "antigravity-cli", name), {
              encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, signal,
            });
            const { token, id_token_email } = login(data);
            secrets.push(token.access_token, token.refresh_token ?? "", id_token_email ?? "");
            await writeFile(join(cli, name), data, options);
          }
          await writeFile(join(cli, "settings.json"), JSON.stringify({
            modelProvider: apiKey ? "gemini" : undefined,
            permissions: allowShell ? undefined : {
              deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"],
            },
          }), options);
          if (!allowShell || mcpServers.length) await mkdir(config, { recursive: true, mode: 0o700 });
          if (!allowShell) {
            await writeFile(join(config, "hooks.json"), JSON.stringify(toolPolicy), options);
            await writeFile(join(config, "allow-tool.cjs"), `
const { toolCall } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const servers = ${JSON.stringify(Object.keys(servers))};
const name = toolCall?.name;
const allowed = typeof name === "string" && (name === "finish" ||
  servers.some(server => name.startsWith("mcp_" + server + "_") && name.length > server.length + 5) ||
  (name === "call_mcp_tool" && servers.includes(toolCall.args?.ServerName) && typeof toolCall.args?.ToolName === "string"));
if (allowed) process.stdout.write("allow");
`, options);
          }
          if (mcpServers.length) {
            // With read_file denied the model cannot inspect lazy schemas.
            // A read-only schema cache selects agy's documented eager fallback.
            if (!allowShell) await mkdir(join(cli, "mcp"), { mode: 0o500 });
            await writeFile(join(config, "mcp_config.json"), JSON.stringify({ mcpServers: servers }), options);
          }
        },
        catch: () => new HarnessError(),
      }));
      const env = { ...directories.env, GEMINI_API_KEY: apiKey, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
      const args = ["--output-format", "stream-json", "--dangerously-skip-permissions", "--disable-slash-commands", "--model", model];
      // Send exactly one user frame and EOF. Prompts can contain credentials
      // or exceed the OS argument limit, including on follow-up turns.
      args.push("--input-format", "stream-json");
      const stdin = JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
      const names = Object.keys(servers).sort((a, b) => b.length - a.length);
      const parse = agyParser(model, send, secrets, names, ctx.trace);
      yield* execute(executable, args, { ...directories, env }, stdin, Scope.close(proxies, Exit.void), line => {
        const outcome = parse(line);
        if (outcome === "cancelled") Deferred.doneUnsafe(stopped, Effect.fail(new RunCancelledError()));
        if (outcome === "completed") succeeded = true;
      });
      if (Deferred.isDoneUnsafe(stopped)) return yield* Deferred.await(stopped);
      if (!succeeded) return yield* new HarnessError();
    }));
    const outcome: Outcome = yield* Effect.raceFirst(withDeadline(Deferred.await(stopped), ctx), work).pipe(
      Effect.as("completed" as const),
      Effect.catchTags({
        RunCancelledError: () => Effect.succeed("cancelled" as const),
        RunTimeoutError: () => Effect.succeed("timeout" as const),
        BudgetExceededError: () => Effect.succeed("budget.exceeded" as const),
      }),
      Effect.catch(() => Effect.succeed("failed" as const)),
    );
    if (outcome === "failed" && !failed) send({ type: "error", message: "Antigravity failed or usage could not be verified" });
    if (outcome === "budget.exceeded") send({ type: "budget.exceeded",
      costUsdNanos: usage.costUsdNanos, thresholdUsd: budget.maxUsd });
    const summary = { runId, outcome, durationMs: Math.round(performance.now() - start), usage };
    send({ type: "run.completed", ...summary });
    return summary;
  });
}
