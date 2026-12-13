import { z } from "zod";
import type { EventBody, Tokens } from "../contracts/index.ts";

const count = z.int().nonnegative();
const envelope = z.object({
  type: z.string(),
  usage: z.object({
    input_tokens: count,
    cached_input_tokens: count,
    cache_write_input_tokens: count.default(0),
    output_tokens: count,
  }).nullish(),
  error: z.object({ message: z.string() }).nullish(),
  item: z.object({
    id: z.string(),
    type: z.string(),
    tool: z.string().optional(),
    server: z.string().optional(),
    status: z.string().optional(),
    text: z.string().optional(),
    error: z.unknown().optional(),
    arguments: z.unknown().optional(),
    result: z.unknown().optional(),
    changes: z.array(z.object({ path: z.string() })).optional(),
  }).optional(),
});

export function codexParser(emit: (event: EventBody) => void, finishTurn: (tokens: Tokens) => void, preview?: (value: unknown) => string) {
  const starts = new Map<string, number>();
  return (line: string) => {
    const { type, usage, item, error } = envelope.parse(JSON.parse(line));
    switch (type) {
      case "turn.started":
        return emit({ type: "status", state: "running" });
      case "error": // also emitted on recoverable stream reconnects
        return emit({ type: "status", state: "retrying" });
      case "turn.failed":
        return emit({ type: "error", message: error?.message ?? "Turn failed" });
      case "turn.completed":
        if (!usage) throw new Error("Missing usage");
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
