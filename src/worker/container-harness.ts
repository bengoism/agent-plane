import { Effect, Fiber, Layer, Schema as S } from "effect";
import type { RunSummary } from "../contracts/index.ts";
import { frame } from "../contracts/stream.ts";
import { HarnessError } from "../errors.ts";
import { Harness, withDeadline, type Emit, type RunContext } from "../runner/harness.ts";

export interface ContainerBinding {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}
export interface Bindings {
  STUDIO_HEAVY: ContainerBinding;
  LIGHT_MCP: ContainerBinding;
  RUNNER_SECRET: string;
}

export const CloudflareContainerHarnessLayer = (kind: "codex" | "claude-sdk", env: Bindings) =>
  Layer.succeed(Harness, {
    kind,
    run: Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
      const { config } = ctx;
      const { runId, containerProfile } = config;
      if (config.harness !== kind || !env.RUNNER_SECRET) return yield* new HarnessError();
      const namespace = containerProfile === "studio-heavy" ? env.STUDIO_HEAVY : env.LIGHT_MCP;
      // Use a fresh instance per turn. Late cancellation can never reach the next turn.
      const target = namespace.getByName(runId + "-" + crypto.randomUUID());
      const post = (path: string, signal: AbortSignal, body?: string) =>
        target.fetch(new Request("https://runner/internal/runs" + path, { method: "POST", signal, body,
          headers: { authorization: "Bearer " + env.RUNNER_SECRET, "content-type": "application/json",
            ...(body && ctx.apiKey ? { "x-provider-api-key": ctx.apiKey } : {}) } }));
      let completed = false;
      const cancel = Effect.tryPromise({
        try: async signal => {
          const res = await post("/" + runId + "/cancel", signal);
          await res.body?.cancel();
          if (!res.ok) throw new HarnessError();
        },
        catch: () => new HarnessError(),
      }).pipe(Effect.timeout(10000), Effect.catch(() => Effect.logWarning("Container cancellation failed")));
      const consume = Effect.tryPromise({
        try: async signal => {
          const res = await post("", signal, JSON.stringify(config));
          if (!res.ok || !res.body) {
            await res.body?.cancel();
            throw new HarnessError();
          }
          const reader = res.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
          let buffer = "", seq = 0, summary: RunSummary | undefined;
          const abort = () => { void reader.cancel().catch(() => {}); };
          signal.addEventListener("abort", abort, { once: true });
          try {
            while (true) {
              signal.throwIfAborted();
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let end;
              while ((end = buffer.indexOf("\n")) !== -1) {
                if (summary || end > 16_000_000) throw new HarnessError();
                const event = S.decodeUnknownSync(frame)(JSON.parse(buffer.slice(0, end)));
                buffer = buffer.slice(end + 1);
                if ("trace" in event) { ctx.trace?.(event.trace); continue; }
                if (event.runId !== runId || event.seq !== ++seq) throw new HarnessError();
                emit(event);
                if (event.type === "run.completed") {
                  const { outcome, durationMs, usage } = event;
                  summary = { runId, outcome, durationMs, usage };
                }
              }
              if (buffer.length > 16_000_000) throw new HarnessError();
            }
            if (buffer || decoder.decode() || !summary) throw new HarnessError();
            completed = true;
            return summary;
          } finally {
            signal.removeEventListener("abort", abort);
            await reader.cancel().catch(() => {});
          }
        },
        catch: () => new HarnessError(),
      });
      // During TERM the runner can still flush metering events. Keep its stream
      // alive until the interrupt acknowledgement and EOF, then close the scope.
      const reader = yield* Effect.uninterruptible(Effect.gen(function*() {
        const fiber = yield* Effect.forkScoped(consume, { uninterruptible: false });
        yield* Effect.addFinalizer(() => completed ? Effect.void : cancel.pipe(
          Effect.andThen(Fiber.await(fiber).pipe(Effect.timeout(3000), Effect.ignore))));
        return fiber;
      }));
      return yield* withDeadline(Fiber.join(reader), ctx);
    }),
  });
