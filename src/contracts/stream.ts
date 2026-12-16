import { Schema as S } from "effect";
import { RunContract } from "./index.ts";

export const traceFrameBytes = 256 * 1024;

const n = S.Int.check(S.isGreaterThanOrEqualTo(0));
const usage = S.Struct({ inputTokens: n, cachedInputTokens: n, cacheWriteInputTokens: n, outputTokens: n, costUsdNanos: n });
const scoped = { parentCallId: S.optionalKey(S.String) };
const call = { ...scoped, callId: S.String, tool: S.String };
const tool = { ...call, server: S.optionalKey(S.String), payload: S.optionalKey(S.String) };
const common = { runId: RunContract.fields.runId, seq: n, ts: S.String };
export const frame = S.Union([
  S.Struct({ trace: S.Json }),
  S.Struct({ ...common, type: S.Literal("run.started"), harness: RunContract.fields.harness, model: S.String }),
  S.Struct({ ...common, type: S.Literal("status"), state: S.Literals(["running", "retrying"]) }),
  S.Struct({ ...common, type: S.Literal("status"), state: S.Literal("mcp"), server: S.String, method: S.String,
    tool: S.optionalKey(S.String), httpStatus: n, durationMs: n }),
  S.Struct({ ...common, ...scoped, type: S.Literals(["thought", "text"]), text: S.String }),
  S.Struct({ ...common, type: S.Literal("tool.started"), ...tool }),
  S.Struct({ ...common, type: S.Literal("tool.completed"), ...tool, ok: S.Boolean, durationMs: S.optionalKey(n) }),
  S.Struct({ ...common, ...call, type: S.Literal("subagent.started"),
    description: S.optionalKey(S.String), subagentType: S.optionalKey(S.String) }),
  S.Struct({ ...common, ...call, type: S.Literal("subagent.completed"),
    ok: S.optionalKey(S.Boolean), durationMs: S.optionalKey(n), usage: S.optionalKey(usage) }),
  S.Struct({ ...common, type: S.Literal("artifact"), path: S.String }),
  S.Struct({ ...common, type: S.Literal("usage"), usage }),
  S.Struct({ ...common, type: S.Literals(["budget.warning", "budget.exceeded"]), costUsdNanos: n, thresholdUsd: S.Finite }),
  S.Struct({ ...common, type: S.Literal("error"), message: S.String }),
  S.Struct({ ...common, type: S.Literal("run.completed"), usage, durationMs: n,
    outcome: S.Literals(["completed", "failed", "cancelled", "timeout", "budget.exceeded"]) }),
]);
