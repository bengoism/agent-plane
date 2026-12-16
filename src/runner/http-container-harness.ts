import { Effect, Fiber, Layer, Schema as S } from "effect";
import type { ContainerProfile, RunConfig, RunSummary, RunnerKind } from "../contracts/index.ts";
import { frame } from "../contracts/stream.ts";
import { HarnessError } from "../errors.ts";
import { Harness, withDeadline, type Emit, type RunContext } from "./harness.ts";

interface Transport {
  secret: string;
  target(config: RunConfig, policy?: RunContext["environment"]): {
    origin: string;
    turn?: string;
    fetch(request: Request): Promise<Response>;
  } | undefined;
}

export const runnerTransport = (secret: string, origins: Partial<Record<ContainerProfile, string>>): Transport => ({
  secret,
  target({ containerProfile }) {
    const origin = Object.hasOwn(origins, containerProfile) ? origins[containerProfile] : undefined;
    // Follow-ups reuse a run ID on the same long-lived server.
    return origin ? { origin, turn: crypto.randomUUID(), fetch: request => fetch(request, { redirect: "manual" }) } : undefined;
  },
});

export const HttpContainerHarnessLayer = (kind: RunnerKind, transport: Transport) =>
  Layer.succeed(Harness, {
    kind,
    run: Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
      const { config } = ctx;
      const { runId } = config;
      if (config.harness !== kind || !transport.secret) return yield* new HarnessError();
      const target = transport.target(config, ctx.environment);
      if (!target) return yield* new HarnessError();
      const post = (path: string, signal: AbortSignal, body?: string) =>
        target.fetch(new Request(target.origin + "/internal/runs" + path, { method: "POST", signal, body,
          headers: { authorization: "Bearer " + transport.secret, "content-type": "application/json",
            ...(target.turn ? { "x-runner-turn": target.turn } : {}),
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
          // Older private runners strictly reject unknown keys. Omission keeps shell off.
          const payload = config.allowShell ? config : { ...config, allowShell: undefined };
          const res = await post("", signal, JSON.stringify(payload));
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
