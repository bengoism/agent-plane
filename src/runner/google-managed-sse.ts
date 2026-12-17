import { Schema as S } from "effect";
import type { EventBody } from "../contracts/index.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { HarnessError } from "../errors.ts";
import { mask } from "./redact.ts";

const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
export const resourceId = S.String.check(S.isPattern(/^[\w-]{1,512}$/));
const counters = S.Struct({
  total_input_tokens: count, total_cached_tokens: S.optionalKey(count),
  total_output_tokens: count, total_thought_tokens: S.optionalKey(count),
});
const str = S.optionalKey(S.String);
const interaction = S.Struct({
  id: resourceId, environment_id: S.optionalKey(resourceId), status: str, usage: S.optionalKey(counters),
});
const step = S.Struct({
  type: S.String, name: str, id: str, call_id: str, is_error: S.optionalKey(S.Boolean),
  arguments: S.optionalKey(S.Unknown),
});
const header = S.Struct({ event_type: str });
const frame = S.Struct({
  index: S.optionalKey(count), step: S.optionalKey(step), usage: S.optionalKey(counters),
  delta: S.optionalKey(S.Unknown), interaction: S.optionalKey(interaction),
});
const text = S.Struct({ type: S.Literal("text"), text: S.String });
const summary = S.Struct({ type: S.Literal("thought_summary"), content: text });
const path = S.Struct({ path: S.String });
const known = new Set(["interaction.created", "interaction.completed", "step.start", "step.delta", "step.stop", "error"]);

// Bound incomplete lines as well as multi-line events, including ignored fields.
// Never pass raw provider frames (signatures, headers, binary deltas) to trace.
export function googleFrames() {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "", name = "", data = "", size = 0;
  return function* feed(chunk: Uint8Array) {
    for (let offset = 0; offset < chunk.length; offset += 16384) {
      const part = decoder.decode(chunk.subarray(offset, offset + 16384), { stream: true });
      let start = 0;
      while (start < part.length) {
        const end = part.indexOf("\n", start);
        const segment = part.slice(start, end < 0 ? undefined : end);
        if ((size += segment.length + 1) > 1024 * 1024) throw new HarnessError();
        line += segment;
        if (end < 0) break;
        start = end + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) {
          if (data && data.trim() !== "[DONE]" && (!name || known.has(name))) {
            const raw: unknown = JSON.parse(data);
            const type = S.decodeUnknownSync(header)(raw).event_type ?? name;
            if (known.has(type)) yield { type, ...S.decodeUnknownSync(frame)(raw) };
          }
          data = name = "";
          size = 0;
        } else if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5) + "\n";
        line = "";
      }
    }
  };
}

export function googleUsage(model: string, raw: typeof counters.Type) {
  // Interactions includes reads in input but reports thinking separately.
  return addUsage(model, emptyUsage(), {
    inputTokens: raw.total_input_tokens, cachedInputTokens: raw.total_cached_tokens ?? 0,
    cacheWriteInputTokens: 0, outputTokens: raw.total_output_tokens + (raw.total_thought_tokens ?? 0),
  });
}

type Frame = ReturnType<ReturnType<typeof googleFrames>> extends Generator<infer F> ? F : never;

// Replays have no cursor. Commit only complete steps, and discard all partial
// deltas on disconnect. Join text across steps before matching known secrets.
export function googleSteps(send: (event: EventBody) => void, secrets: string[]) {
  const seen = new Set<number>();
  const calls = new Map<string, string>();
  let output = "", thought = "";
  const clean = (s: string) => mask(s, secrets).toWellFormed().replaceAll("\0", "\ufffd");
  function connect() {
    const pending = new Map<number, { step: typeof step.Type; value: string }>();
    let buffered = 0;
    return (event: Frame) => {
      const { index, delta } = event;
      if (index === undefined) throw new HarnessError();
      if (seen.has(index)) return false;
      if (event.type === "step.start") {
        if (!event.step || pending.size >= 32 || pending.has(index)) throw new HarnessError();
        const { type, name, id, call_id, arguments: args, is_error } = event.step;
        if ([type, name, id, call_id].some(s => s && s.length > 512)) throw new HarnessError();
        const file = S.is(path)(args) && args.path.length <= 4096 ? { path: args.path } : undefined;
        pending.set(index, { step: { type, name, id, call_id, is_error, arguments: file }, value: "" });
        return false;
      }
      const current = pending.get(index);
      if (!current) throw new HarnessError();
      const { step: s } = current;
      if (event.type === "step.delta") {
        const part = s.type === "model_output" && S.is(text)(delta) ? delta.text
          : s.type === "thought" && S.is(summary)(delta) ? delta.content.text : "";
        if ((buffered += part.length) + output.length + thought.length > 256 * 1024) throw new HarnessError();
        current.value += part;
        return false;
      }
      if (seen.size >= 4096) throw new HarnessError();
      pending.delete(index);
      seen.add(index);
      buffered -= current.value.length;
      if (s.type === "model_output") output += current.value;
      if (s.type === "thought") thought += current.value;
      if (s.type.endsWith("_call")) {
        const callId = clean(s.id ?? String(index));
        const tool = clean(s.name ?? s.type.slice(0, -5));
        calls.set(callId, tool);
        send({ type: "tool.started", callId, tool });
        if (["write_to_file", "replace_file_content"].includes(tool) && S.is(path)(s.arguments)) {
          send({ type: "artifact", path: clean(s.arguments.path) });
        }
      } else if (s.type.endsWith("_result")) {
        const callId = clean(s.call_id ?? String(index));
        const tool = calls.get(callId) ?? clean(s.name ?? s.type.slice(0, -7));
        send({ type: "tool.completed", callId, tool, ok: !s.is_error });
        calls.delete(callId);
      }
      return true;
    };
  }
  function finish() {
    if (thought) send({ type: "thought", text: clean(thought) });
    if (output) send({ type: "text", text: clean(output) });
  }
  return { connect, finish };
}
