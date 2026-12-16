import { Schema as S } from "effect";
import type { EventBody, Tokens, Usage } from "../contracts/index.ts";
import { addUsage, emptyUsage } from "../contracts/usage.ts";
import { HarnessError } from "../errors.ts";
import { mask, redact } from "./redact.ts";

const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const str = S.optionalKey(S.String);
const counters = S.Struct({
  input_tokens: count, cache_read_tokens: count, output_tokens: count,
  thinking_tokens: count, total_tokens: S.optionalKey(count),
});
const isMcpCall = S.is(S.Struct({ ServerName: S.String, ToolName: S.String, Arguments: S.Unknown }));
const step = S.Struct({
  conversation_id: S.String, step_index: count, state: S.String, step_type: S.String,
  duration_seconds: S.optionalKey(S.Finite.check(S.isGreaterThanOrEqualTo(0))),
  text_delta: str, usage: S.optionalKey(counters), tool_name: str,
  tool_info: S.optionalKey(S.Struct({
    name: str, parameters: S.optionalKey(S.Unknown), output: S.optionalKey(S.Unknown),
    error: S.optionalKey(S.Unknown),
  })),
  subagent_info: S.optionalKey(S.Struct({ subagents: S.Array(S.Struct({
    type_name: str, role: str, initial_prompt: str, conversation_id: str,
  })) })),
});
const result = S.Struct({ status: S.String, response: str, error: str, usage: S.optionalKey(counters) });
const decode = S.decodeUnknownSync(S.Struct({
  event: S.String, conversation_id: str, init: S.optionalKey(S.Struct({ model: str })),
  step_update: S.optionalKey(step), result: S.optionalKey(result),
}));

// agy excludes cache reads from input and includes thinking in output.
function tokens(u: typeof counters.Type) {
  if (u.thinking_tokens > u.output_tokens ||
      (u.total_tokens !== undefined && u.total_tokens !== u.input_tokens + u.output_tokens)) throw new HarnessError();
  return { inputTokens: u.input_tokens + u.cache_read_tokens, cachedInputTokens: u.cache_read_tokens,
    cacheWriteInputTokens: 0, outputTokens: u.output_tokens };
}

// Only charge the excess when a summary overlaps already metered steps.
// Cache reads and ordinary input are independent counters.
function excess(total: Tokens, counted: Tokens) {
  const cachedInputTokens = Math.max(0, total.cachedInputTokens - counted.cachedInputTokens);
  const ordinary = Math.max(0, total.inputTokens - total.cachedInputTokens - counted.inputTokens + counted.cachedInputTokens);
  return { inputTokens: ordinary + cachedInputTokens, cachedInputTokens, cacheWriteInputTokens: 0,
    outputTokens: Math.max(0, total.outputTokens - counted.outputTokens) };
}

export function agyParser(model: string, emit: (body: EventBody) => void, secrets: string[],
  servers: readonly string[] = [], trace?: (record: unknown) => void) {
  const clean = (v: string, limit?: number) => mask(v, secrets).slice(0, limit).toWellFormed().replaceAll("\0", "\ufffd");
  const preview = (v: unknown) => v == null ? undefined : clean(JSON.stringify(redact(v, secrets)), 4096);
  const started = new Set<string>(), done = new Set<string>();
  type Parent = { callId: string; stepId: string };
  const parents = new Map<string, Parent>(), threads = new Map<string, Usage>();
  const chunks = new Map<string, string>();
  const groups = new Map<string, { children: Usage; summary: Usage }>();
  const pending = new Map<string, { type: "text" | "thought"; parentCallId?: string; text: string }>();
  let usage = emptyUsage(), main = emptyUsage(), root: string | undefined, text = "", finished = false;

  function charge(delta: Tokens) {
    const next = addUsage(model, usage, delta);
    if (next.costUsdNanos !== usage.costUsdNanos) emit({ type: "usage", usage: next });
    usage = next;
  }

  function meter(id: string, delta: Tokens, parent: Parent | undefined, summary: boolean) {
    if (!parent && !summary) {
      main = addUsage(model, main, delta);
      return charge(delta);
    }
    // A subagent step may cover multiple children. Track the invocation
    // summary separately so a late child or a late summary can fill a gap.
    const groupId = !summary && parent ? parent.stepId : id;
    const group = groups.get(groupId) ?? { children: emptyUsage(), summary: emptyUsage() };
    groups.set(groupId, group);
    if (summary) {
      group.summary = addUsage(model, emptyUsage(), delta);
      charge(excess(group.summary, group.children));
    } else if (parent) {
      threads.set(parent.callId, addUsage(model, threads.get(parent.callId) ?? emptyUsage(), delta));
      const covered = excess(group.summary, group.children);
      group.children = addUsage(model, group.children, delta);
      charge(excess(delta, covered));
    }
  }

  function words(type: "text" | "thought", parentCallId: string | undefined, value: string, final = false) {
    const key = type + ":" + (parentCallId ?? "main");
    const safe = clean((pending.get(key)?.text ?? "") + value);
    pending.delete(key);
    // Keep a possible credential prefix until we see the next step or result.
    let end = safe.length;
    if (!final) for (const secret of secrets) {
      if (!secret) continue;
      const start = Math.max(0, safe.length - secret.length + 1);
      for (let i = safe.indexOf(secret[0]!, start); i >= 0 && i < end; i = safe.indexOf(secret[0]!, i + 1)) {
        if (secret.startsWith(safe.slice(i))) { end = i; break; }
      }
    }
    const scope = parentCallId ? { parentCallId } : {};
    if (end < safe.length) pending.set(key, { type, ...scope, text: safe.slice(end) });
    if (end) emit({ type, ...scope, text: safe.slice(0, end) });
  }

  return (line: string) => {
    if (finished) throw new HarnessError();
    const raw = JSON.parse(line);
    const e = decode(raw);
    // Individual deltas may split a secret. Only expose assembled, masked text.
    if (trace) {
      if (e.step_update?.text_delta) raw.step_update.text_delta = "[streamed]";
      trace(redact(raw, secrets));
    }
    if (e.event === "init") {
      if (e.init?.model && e.init.model !== model) throw new HarnessError();
      root = e.conversation_id;
      emit({ type: "status", state: "running" });
      return;
    }
    if (e.event === "result") {
      finished = true;
      const r = e.result;
      if (!r) throw new HarnessError();
      if (r.usage) {
        const total = tokens(r.usage);
        const missing = excess(main, total);
        if (r.status === "SUCCESS" && (missing.inputTokens || missing.outputTokens)) throw new HarnessError();
        charge(excess(total, usage));
      }
      if (r.status === "CANCELED" || r.status === "INTERRUPTED") return "cancelled";
      if (r.status !== "SUCCESS") {
        const message = clean(r.error ?? "").split(/[\r\n\u2028\u2029]|, Details:/, 1)[0]!.trim();
        emit({ type: "error", message: message.slice(0, 300).toWellFormed() || "Antigravity failed" });
        return;
      }
      if (!r.usage || !usage.costUsdNanos) throw new HarnessError();
      const suffix = r.response?.startsWith(text) ? r.response.slice(text.length) : "";
      words("text", undefined, suffix, true);
      for (const tail of pending.values()) emit(tail);
      return "completed";
    }
    if (e.event !== "step_update") return;
    const s = e.step_update;
    if (!s) throw new HarnessError();
    root ??= s.conversation_id;
    const parent = parents.get(s.conversation_id), parentCallId = parent?.callId;
    if (s.conversation_id !== root && !parentCallId) throw new HarnessError();
    const scope = parentCallId ? { parentCallId } : {};
    const id = (parentCallId ?? "main") + ":" + s.step_index;
    if (done.has(id)) return;
    const terminal = s.state === "DONE" || s.state === "ERROR";
    const ok = s.state === "DONE" && !s.tool_info?.error;
    const durationMs = s.duration_seconds === undefined ? undefined : Math.round(s.duration_seconds * 1000);
    if (terminal) done.add(id);
    if (s.step_type === "agent_response" || s.step_type === "thinking" || s.step_type === "thought") {
      const value = (chunks.get(id) ?? "") + (s.text_delta ?? "");
      if (!terminal) chunks.set(id, value);
      else {
        chunks.delete(id);
        const type = s.step_type === "agent_response" ? "text" : "thought";
        if (!parentCallId && type === "text") text += value;
        if (value) words(type, parentCallId, value);
      }
    }
    if (s.subagent_info) {
      const children = s.subagent_info.subagents;
      for (const [i, child] of children.entries()) {
        const callId = id + ":" + i;
        if (child.conversation_id) parents.set(child.conversation_id, { callId, stepId: id });
        const call = { ...scope, callId, tool: clean(s.tool_name ?? "invoke_subagent", 200) };
        if (!started.has(callId)) {
          started.add(callId);
          emit({ type: "subagent.started", ...call, description: clean(child.role || child.initial_prompt || "", 200),
            subagentType: clean(child.type_name ?? "", 200) });
        }
        if (terminal) emit({ type: "subagent.completed", ...call, ok, durationMs,
          usage: children.length === 1 && s.usage ? addUsage(model, emptyUsage(), tokens(s.usage)) : threads.get(callId) });
      }
    } else if (s.step_type === "tool") {
      const info = s.tool_info, name = s.tool_name ?? info?.name ?? "tool";
      const lazy = name === "call_mcp_tool" && isMcpCall(info?.parameters) && servers.includes(info.parameters.ServerName)
        ? info.parameters : undefined;
      const server = lazy?.ServerName ?? servers.find(key => name.startsWith("mcp_" + key + "_"));
      const tool = lazy?.ToolName ?? (server ? name.slice(server.length + 5) : name);
      const call = { ...scope, callId: id, tool: clean(tool, 200), server: server && clean(server) };
      if (!started.has(id)) {
        started.add(id);
        emit({ type: "tool.started", ...call, payload: preview(lazy ? lazy.Arguments : info?.parameters) });
      }
      if (terminal) emit({ type: "tool.completed", ...call, ok, durationMs, payload: preview(info?.error ?? info?.output) });
    }
    if (terminal && s.usage) meter(id, tokens(s.usage), parent, !!s.subagent_info);
  };
}
