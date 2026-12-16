import type { RunnerKind } from "../contracts/index.ts";
import { AgyHarnessAdapter } from "./agy-adapter.ts";
import { ClaudeSdkHarnessLayer } from "./claude-sdk-adapter.ts";
import { CodexHarnessAdapter } from "./codex-adapter.ts";
import type { HarnessLayer } from "./harness.ts";

export type HarnessRegistry = Record<RunnerKind, HarnessLayer>;
export const registry: HarnessRegistry = {
  agy: AgyHarnessAdapter.layer(), codex: CodexHarnessAdapter.layer(), "claude-sdk": ClaudeSdkHarnessLayer(),
};
