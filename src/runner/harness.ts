import type { RunnerPolicy } from "../contracts/environments.ts";
import { Context, Effect, type Layer, type Scope } from "effect";
import type { HarnessKind, NormalizedRunEvent, RunConfig, RunSummary, Usage } from "../contracts/index.ts";
import { BudgetExceededError, HarnessError, McpProxyError, RunCancelledError, RunTimeoutError,
  type StorageError, type OpenAIPolicyError, type GooglePolicyError, type ValidationError } from "../errors.ts";

export type Emit = (event: NormalizedRunEvent) => void;
export interface OpenAISession {
  requestId: string;
  lookupUntil?: number;
  turnId?: string;
}

export interface GoogleSession {
  environmentId?: string;
  interactionIds: readonly string[];
  credentialIds: readonly string[];
  credentialSetupUntil?: number;
}

export interface RunContext {
  config: RunConfig;
  environment?: RunnerPolicy;
  apiKey?: string;
  signal?: AbortSignal;
  trace?: (record: unknown) => void;
  secrets?: string[];
  session?: { id: string; vault?: string; google?: GoogleSession; openai?: OpenAISession; usage: Usage };
  onSessionClosed?: () => Effect.Effect<void, StorageError>;
  onVault?: (vault: string) => Effect.Effect<void, StorageError>;
  onSession?: (id: string, vault?: string, google?: GoogleSession, openai?: OpenAISession) => Effect.Effect<void, StorageError>;
}

export type RunError = HarnessError | BudgetExceededError | RunCancelledError | RunTimeoutError
  | ValidationError | OpenAIPolicyError | GooglePolicyError | McpProxyError | StorageError;

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  closeSession?(id: string, vault?: string, interrupt?: boolean, google?: GoogleSession, openai?: OpenAISession): Effect.Effect<void, HarnessError>;
  run(ctx: RunContext, emit: Emit): Effect.Effect<RunSummary, RunError, Scope.Scope>;
}

export class Harness extends Context.Service<Harness, HarnessAdapter>()("agent-plane/Harness") {}
export type HarnessLayer = Layer.Layer<Harness>;

export const runHarness = Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
  const adapter = yield* Harness;
  return yield* Effect.scoped(adapter.run(ctx, emit));
});

// CLI signals are external cancellation requests. Fiber interruption stays an
// interruption so that the control plane can await cleanup before publishing.
export function withDeadline<A, E>(work: Effect.Effect<A, E>, { signal, config }: RunContext) {
  const timed = work.pipe(Effect.timeout(config.budget.timeoutMs),
    Effect.catchTag("TimeoutError", () => Effect.fail(new RunTimeoutError())));
  if (!signal) return timed;
  const cancel = Effect.fail(new RunCancelledError());
  if (signal.aborted) return cancel;
  return Effect.raceFirst(timed, Effect.callback<never, RunCancelledError>(resume => {
    const stop = () => resume(cancel);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  }));
}
