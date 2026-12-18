import { Schema as S } from "effect";
import type { EventBody } from "../contracts/index.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { HarnessError } from "../errors.ts";
import { mask } from "./redact.ts";
import { sseFrames } from "./sse-frames.ts";

export const resource = S.String.check(S.isPattern(/^[\w-]{1,512}$/));
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const tokens = S.Struct({
  input_tokens: count, input_tokens_details: S.Struct({ cached_tokens: count }),
  output_tokens: count, output_tokens_details: S.Struct({ reasoning_tokens: count }),
});
export const turnSchema = S.Struct({
  id: resource, session_id: resource, subagent_id: S.NullOr(resource), status: S.String,
  error: S.optionalKey(S.NullOr(S.Struct({ code: S.String }))),
  usage: S.NullOr(tokens),
});
export type Turn = typeof turnSchema.Type;
export function openaiUsage(model: string, raw: typeof tokens.Type) {
  // Both detail counts are subsets. The root turn already includes delegated work.
  if (raw.output_tokens_details.reasoning_tokens > raw.output_tokens) throw new HarnessError();
  return addUsage(model, emptyUsage(), {
    inputTokens: raw.input_tokens, cachedInputTokens: raw.input_tokens_details.cached_tokens,
    outputTokens: raw.output_tokens, cacheWriteInputTokens: 0,
  });
}

const text = S.Struct({ type: S.Literal("output_text"), text: S.String });
const itemSchema = S.Struct({ type: S.String, id: S.NullOr(resource), turn_id: resource });
const message = S.Struct({ role: S.Literal("assistant"), phase: S.optionalKey(S.NullOr(S.String)), content: S.Array(S.Unknown) });
const call = S.Struct({
  name: S.optionalKey(S.String.check(S.isMaxLength(512))), status: S.String,
  exit_code: S.optionalKey(S.NullOr(S.Int)), error: S.optionalKey(S.Unknown),
});
const known = new Set(["error", ...[
  "created", "failed", "expired", "environment.failed", "requires_action", "budget_reached",
  "turn.created", "turn.in_progress", "turn.completed", "turn.failed", "turn.cancelled",
  "turn.item.added", "turn.item.done",
].map(name => "agent.session." + name)]);
const header = S.Struct({ type: S.String });
const frame = S.Struct({
  type: S.String, usage: S.optionalKey(S.NullOr(tokens)), event_id: S.String.check(S.isMaxLength(512)), session_id: S.optionalKey(resource),
  session: S.optionalKey(S.Struct({ id: resource })), turn: S.optionalKey(turnSchema),
  item: S.optionalKey(S.Unknown),
});
export function openaiFrames() {
  return sseFrames(known, (raw, name) => {
    const { type } = S.decodeUnknownSync(header)(raw);
    if (known.has(type) && (!name || name === type)) return S.decodeUnknownSync(frame)(raw);
  });
}

// Commit whole items only. On reconnect, rebuild text in saved order and
// deduplicate tool transitions by item ID even if the event IDs change.
export function openaiItems(send: (event: EventBody) => void, secrets: string[]) {
  const started = new Set<string>(), done = new Set<string>();
  const messages = new Map<string, string>();
  let size = 0;
  const clean = (s: string) => mask(s, secrets).toWellFormed().replaceAll("\0", "\ufffd");
  function accept(raw: unknown, turn: string, complete: boolean) {
    const type = S.decodeUnknownSync(header)(raw).type;
    if (!["message", "command_execution", "mcp_call"].includes(type)) return;
    const { id: key, turn_id } = S.decodeUnknownSync(itemSchema)(raw);
    const id = key ?? "message." + messages.size;
    if (turn_id !== turn || done.has(id)) return;
    if (started.size + done.size + messages.size >= 4096) throw new HarnessError();
    if (type === "message" && complete && !messages.has(id) && S.is(message)(raw) && raw.phase !== "commentary") {
      const value = raw.content.filter(S.is(text)).map(p => p.text).join("");
      if ((size += value.length) > 256 * 1024) throw new HarnessError();
      messages.set(id, value);
    }
    if (type !== "command_execution" && type !== "mcp_call") return;
    const info = S.decodeUnknownSync(call)(raw);
    const tool = clean(info.name ?? type), callId = clean(id);
    if (!started.has(id)) {
      started.add(id);
      send({ type: "tool.started", tool, callId });
    }
    if (complete) {
      done.add(id);
      send({ type: "tool.completed", tool, callId, ok: info.status === "completed" &&
        info.error == null && (type !== "command_execution" || info.exit_code === 0) });
    }
  }
  return {
    accept,
    resetText() { messages.clear(); size = 0; },
    finish() {
      const value = clean([...messages.values()].join(""));
      if (value) send({ type: "text", text: value });
    },
  };
}
