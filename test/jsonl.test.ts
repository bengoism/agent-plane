import { test } from "node:test";
import assert from "node:assert/strict";
import type { EventBody } from "../src/contracts/index.ts";
import { codexParser } from "../src/runner/codex-jsonl.ts";

test("0.177.3 MCP lifecycle, optional message fields and turn counters without raw payloads", () => {
  const events: EventBody[] = [];
  const parse = codexParser(e => events.push(e), t => {
    assert.deepEqual(t, { inputTokens: 17286, cachedInputTokens: 15872, cacheWriteInputTokens: 0, outputTokens: 71 });
    events.push({ type: "usage", usage: { ...t, costUsdNanos: 20500800 } });
  });
  const call = { id: "item_1", type: "mcp_tool_call", server: "beta", tool: "inspect_page",
    arguments: { pageNumber: 1 }, error: null };
  parse('{"type":"thread.started","thread_id":"a"}');
  parse('{"type":"turn.started"}');
  parse(JSON.stringify({ type: "item.started", item: { ...call, result: null, status: "in_progress" } }));
  parse(JSON.stringify({ type: "item.completed", item: { ...call, status: "completed",
    result: { content: [{ type: "image", data: "secret" }] } } }));
  parse('{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"ok","phase":"final_answer"}}');
  parse('{"type":"turn.completed","usage":{"input_tokens":17286,"cached_input_tokens":15872,"cache_write_input_tokens":0,"output_tokens":71,"reasoning_output_tokens":0}}');
  assert.deepEqual(events.map(e => e.type), ["status", "tool.started", "tool.completed", "text", "usage"]);
  assert(!/secret|pageNumber/.test(JSON.stringify(events)));
  assert.throws(() => parse("garbage"));
  assert.throws(() => parse('{"type":"turn.completed"}'));
  assert.throws(() => parse('{"type":"turn.completed","usage":{"input_tokens":-1}}'));
});

test("failed tools, recoverable errors and fatal turns", () => {
  const events: EventBody[] = [];
  const parse = codexParser(e => events.push(e), () => assert.fail());
  parse('{"type":"item.completed","item":{"id":"1","type":"mcp_tool_call","status":"failed","error":{"message":"private"}}}');
  parse('{"type":"error","message":"retry"}');
  parse('{"type":"turn.failed","error":{"message":"budget reached"}}');
  assert.deepEqual(events.map(e => e.type), ["tool.completed", "status", "error"]);
  assert(events[0]?.type === "tool.completed" && !events[0].ok);
  assert(!JSON.stringify(events).includes("private"));
});
