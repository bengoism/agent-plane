import type { HarnessKind, NormalizedRunEvent, RunConfig, RunSummary, Usage } from "../contracts/index.ts";

export type Emit = (event: NormalizedRunEvent) => void;
export interface RunContext {
  config: RunConfig;
  signal: AbortSignal;
  trace?: (record: unknown) => void;
  secrets?: string[];
  session?: { id: string; vault?: string; usage: Usage };
  onVault?: (vault: string) => Promise<void>;
  onSession?: (id: string, vault?: string) => Promise<void>;
}

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  closeSession?(id: string, vault?: string, interrupt?: boolean): Promise<void>;
  run(ctx: RunContext, emit: Emit): Promise<RunSummary>;
}
