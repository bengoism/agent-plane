import { environmentSlug } from "./environments.ts";
import { Effect, Schema as S } from "effect";
import { ValidationError } from "../errors.ts";

// Reject extra keys recursively on our wire contracts. Provider envelopes are open.
export const decode = <A>(schema: S.ConstraintDecoder<A>, input: unknown) =>
  S.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new ValidationError({ message: "Invalid request" })),
  );

export const label = S.String.check(S.isPattern(/^[A-Za-z0-9_-]{1,80}$/));
const positive = S.Finite.check(S.isGreaterThan(0));
const budget = S.Struct({
  maxUsd: positive,
  softWarnUsd: positive,
  timeoutMs: S.Int.check(S.isGreaterThan(0), S.isLessThanOrEqualTo(2_147_483_647)),
}).check(S.makeFilter(b => b.softWarnUsd <= b.maxUsd));

export const serverSpec = S.Struct({
  name: label,
  transport: S.optionalKey(S.Literals(["streamable-http", "sse"])),
  url: S.Trim.check(S.makeFilter(value => {
    const url = URL.parse(value);
    return !!url && !url.username && !url.password && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
  })),
  bearerToken: S.String.check(S.isPattern(/^[A-Za-z0-9._~+/-]+=*$/)),
  headers: S.optional(S.Record(S.String, S.String.check(S.isPattern(/^[ -~]+$/)))
    .check(S.makeFilter(h => Object.keys(h).every(k => /^[A-Za-z0-9-]+$/.test(k))))),
});

export const RunContract = S.Struct({
  runId: label,
  harness: S.Literals(["codex", "claude-sdk", "anthropic-managed", "google-managed", "openai-managed", "agy"]),
  model: S.NonEmptyString,
  containerProfile: environmentSlug,
  allowShell: S.optionalKey(S.Boolean),
  prompt: S.Trim.check(S.isMinLength(1)),
  budget,
  mcpServers: S.Array(serverSpec).check(S.makeFilter(list => new Set(list.map(s => s.name)).size === list.length)),
});

export type RunConfig = typeof RunContract.Type;
export type HarnessKind = RunConfig["harness"];
export type HostedKind = "anthropic-managed" | "google-managed" | "openai-managed";
export const isHostedHarness = (kind: HarnessKind): kind is HostedKind =>
  kind === "anthropic-managed" || kind === "google-managed" || kind === "openai-managed";
export type RunnerKind = Exclude<HarnessKind, HostedKind>;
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

type Scoped = { parentCallId?: string };
type Call = Scoped & { callId: string; tool: string };
type Tool = Call & { server?: string; payload?: string };
export type EventBody =
  | { type: "run.started"; harness: HarnessKind; model: string }
  | { type: "status"; state: "running" | "retrying" }
  | { type: "status"; state: "mcp"; server: string; method: string; tool?: string; httpStatus: number; durationMs: number }
  | ({ type: "thought" | "text"; text: string } & Scoped)
  | ({ type: "tool.started" } & Tool)
  | ({ type: "tool.completed"; ok: boolean; durationMs?: number } & Tool)
  | ({ type: "subagent.started"; description?: string; subagentType?: string } & Call)
  | ({ type: "subagent.completed"; ok?: boolean; durationMs?: number; usage?: Usage } & Call)
  | { type: "artifact"; path: string }
  | { type: "usage"; usage: Usage } // cumulative snapshot
  | { type: "budget.warning" | "budget.exceeded"; costUsdNanos: number; thresholdUsd: number }
  | { type: "error"; message: string }
  | ({ type: "run.completed" } & RunSummary);

export type NormalizedRunEvent = { runId: string; seq: number; ts: string } & EventBody;
