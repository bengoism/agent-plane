import type { HarnessKind, NormalizedRunEvent, RunConfig, RunSummary } from "../contracts/index.ts";

export type Emit = (event: NormalizedRunEvent) => void;
export interface RunContext {
  config: RunConfig;
  signal: AbortSignal;
}

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  run(ctx: RunContext, emit: Emit): Promise<RunSummary>;
}
