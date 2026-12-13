import { ClaudeSdkHarnessLayer } from "./claude-sdk-adapter.ts";
import { CodexHarnessAdapter } from "./codex-adapter.ts";
import type { HarnessLayer } from "./harness.ts";

export type HarnessRegistry = Record<"codex" | "claude-sdk", HarnessLayer>;
export const registry: HarnessRegistry = { codex: CodexHarnessAdapter.layer(), "claude-sdk": ClaudeSdkHarnessLayer() };
