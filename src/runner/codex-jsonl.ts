import { Effect, Schema as S } from "effect";
import type { EventBody, Tokens } from "../contracts/index.ts";

const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const envelope = S.Struct({
  type: S.String,
  usage: S.Struct({
    input_tokens: count,
    cached_input_tokens: count,
    cache_write_input_tokens: count.pipe(S.withDecodingDefaultKey(Effect.succeed(0))),
    output_tokens: count,
  }).pipe(S.NullOr, S.optionalKey),
  error: S.Struct({ message: S.String }).pipe(S.NullOr, S.optionalKey),
  item: S.Struct({
    id: S.String,
    type: S.String,
    tool: S.optionalKey(S.String),
    server: S.optionalKey(S.String),
    status: S.optionalKey(S.String),
    text: S.optionalKey(S.String),
    error: S.optionalKey(S.Unknown),
    arguments: S.optionalKey(S.Unknown),
    result: S.optionalKey(S.Unknown),
    changes: S.Array(S.Struct({ path: S.String })).pipe(S.optionalKey),
  }).pipe(S.optionalKey),
});

export function codexParser(emit: (event: EventBody) => void, finishTurn: (tokens: Tokens) => void, preview?: (value: unknown) => string) {
  const starts = new Map<string, number>();
  return (line: string) => {
    const { type, usage, item, error } = S.decodeUnknownSync(envelope)(JSON.parse(line));
    switch (type) {
      case "turn.started":
        return emit({ type: "status", state: "running" });
      case "error": // also emitted on recoverable stream reconnects
        return emit({ type: "status", state: "retrying" });
      case "turn.failed":
        return emit({ type: "error", message: error?.message ?? "Turn failed" });
      case "turn.completed":
        if (!usage) throw new Error("Missing usage");
        if (usage.cached_input_tokens + usage.cache_write_input_tokens > usage.input_tokens) throw new Error("Invalid usage");
        return finishTurn({
          inputTokens: usage.input_tokens,
          cachedInputTokens: usage.cached_input_tokens,
          cacheWriteInputTokens: usage.cache_write_input_tokens,
          outputTokens: usage.output_tokens,
        });
    }
    if (!item || (type !== "item.started" && type !== "item.completed")) return;
    const done = type === "item.completed";
    const callId = item.id;
    switch (item.type) {
      case "agent_message":
      case "reasoning":
        if (done && item.text) emit({ type: item.type === "reasoning" ? "thought" : "text", text: item.text });
        break;
      case "collab_tool_call":
        emit({ type: done ? "subagent.completed" : "subagent.started", callId, tool: item.tool ?? item.type });
        break;
      case "file_change":
        if (done) for (const change of item.changes ?? []) emit({ type: "artifact", path: change.path });
        break;
      case "mcp_tool_call":
      case "command_execution":
      case "web_search": {
        const value = done ? item.result : item.arguments;
        const tool = { callId, tool: item.tool ?? item.type, server: item.server,
          payload: value == null ? undefined : preview?.(value) };
        if (!done) {
          starts.set(callId, performance.now());
          emit({ type: "tool.started", ...tool });
        } else {
          const start = starts.get(callId);
          starts.delete(callId);
          emit({
            type: "tool.completed", ...tool,
            ok: !item.error && (!item.status || item.status === "completed"),
            durationMs: start === undefined ? undefined : Math.round(performance.now() - start),
          });
        }
      }
    }
  };
}
