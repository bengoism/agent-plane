import { z } from "zod";

const name = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const budget = z.strictObject({
  maxUsd: z.number().positive(),
  softWarnUsd: z.number().positive(),
  timeoutMs: z.int().positive().max(2_147_483_647),
}).refine(b => b.softWarnUsd <= b.maxUsd);

export const serverSpec = z.strictObject({
  name,
  url: z.url().refine(value => {
    const url = URL.parse(value);
    if (!url) return false;
    return !url.username && !url.password && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
  }),
  bearerToken: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().regex(/^[ -~]+$/)).optional(),
});

export const RunContract = z.strictObject({
  runId: name,
  harness: z.enum(["codex", "claude-sdk", "anthropic-managed"]),
  model: z.string().min(1),
  containerProfile: z.enum(["studio-heavy", "light-mcp"]),
  prompt: z.string().trim().min(1),
  budget,
  mcpServers: z.array(serverSpec),
}).refine(c => new Set(c.mcpServers.map(s => s.name)).size === c.mcpServers.length);

export type RunConfig = z.infer<typeof RunContract>;
export type HarnessKind = RunConfig["harness"];
export type ContainerProfile = RunConfig["containerProfile"];
export type BudgetConfig = RunConfig["budget"];
export type McpServerSpec = RunConfig["mcpServers"][number];

export interface Tokens {
  inputTokens: number; // includes cache reads and writes
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}
export interface Usage extends Tokens {
  costUsdNanos: number;
}
export type Outcome = "completed" | "failed" | "cancelled" | "timeout" | "budget.exceeded";
export interface RunSummary {
  runId: string;
  outcome: Outcome;
  durationMs: number;
  usage: Usage;
}

type Tool = { callId: string; tool: string; server?: string; payload?: string };
export type EventBody =
  | { type: "run.started"; harness: HarnessKind; model: string }
  | { type: "status"; state: "running" | "retrying" }
  | { type: "status"; state: "mcp"; server: string; method: string; tool?: string; httpStatus: number; durationMs: number }
  | { type: "thought" | "text"; text: string }
  | ({ type: "tool.started" } & Tool)
  | ({ type: "tool.completed"; ok: boolean; durationMs?: number } & Tool)
  | { type: "subagent.started" | "subagent.completed"; callId: string; tool: string }
  | { type: "artifact"; path: string }
  | { type: "usage"; usage: Usage } // cumulative snapshot
  | { type: "budget.warning" | "budget.exceeded"; costUsdNanos: number; thresholdUsd: number }
  | { type: "error"; message: string }
  | ({ type: "run.completed" } & RunSummary);

export type NormalizedRunEvent = { runId: string; seq: number; ts: string } & EventBody;
