import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { Effect } from "effect";
import type { NormalizedRunEvent } from "../src/contracts/index.ts";
import type { RunContext } from "../src/runner/harness.ts";
import { OpenAIManagedHarnessAdapter } from "../src/runner/openai-managed-adapter.ts";
import { openaiFrames } from "../src/runner/openai-managed-sse.ts";

const apiKey = crypto.randomUUID(), bearerToken = crypto.randomUUID();
const context: RunContext = {
  environment: { imageRef: "minimal", allowShell: false, egressMode: "restricted", resourceTier: "standard-1", allowedHosts: [] },
  config: { harness: "openai-managed", runId: "demo", model: "gpt-6.3-astra", prompt: "hello", containerProfile: "minimal",
    mcpServers: [{ name: "docs", url: "https://example.test/mcp", bearerToken }],
    budget: { maxUsd: 1, softWarnUsd: 0.02, timeoutMs: 5000 } },
};
const usage = { input_tokens: 5000, input_tokens_details: { cached_tokens: 1500 }, output_tokens: 900,
  output_tokens_details: { reasoning_tokens: 200 }, total_tokens: 5900 };
const turn = { id: "turn_1", session_id: "sess_1", status: "completed", subagent_id: null, usage };
const event = (type: string, fields: object) => ({ type: "agent.session." + type, event_id: crypto.randomUUID(), ...fields });
const created = event("created", { session: { id: "sess_1" } });
const started = event("turn.created", { turn: { ...turn, status: "queued", usage: null } });
const completed = event("turn.completed", { turn });
const data = (...events: object[]) => events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join("");
const run = async (mock: typeof fetch, ctx = context) => {
  const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
  const adapter = new OpenAIManagedHarnessAdapter({ apiKey, fetch: mock });
  const result = await Effect.runPromise(Effect.scoped(adapter.run({ ...ctx, trace: v => trace.push(v) }, e => events.push(e))));
  return { ...result, events, trace };
};

test("live HTTP SSE disconnect resumes from saved turn and items once, with no raw trace", async t => {
  const paths: string[] = [];
  const tool = { type: "mcp_call", id: "tool", turn_id: turn.id, name: "lookup", status: "completed",
    output: "A".repeat(8192), arguments: "raw-argument" };
  const msg = (id: string, text: string) => ({ type: "message", turn_id: turn.id, id, role: "assistant",
    content: [{ type: "output_text", text }] });
  const added = event("turn.item.added", { item: { ...tool, status: "in_progress" } });
  const server = createServer((req, res) => {
    const url = req.url!;
    paths.push(req.method + " " + url);
    if (url.endsWith("/sessions")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": ping\r\n\r\n" + data(created, started, { type: "future", item: 1 }, added, added));
      res.end(data(event("turn.item.done", { item: tool })) + 'data: {"partial"');
    } else if (url.endsWith("/events")) {
      res.end(data(added, completed));
    } else if (url.includes("/turns?")) res.end(JSON.stringify({ data: [turn] }));
    else if (url.includes("/items?")) {
      const more = !url.includes("&after=m1");
      res.end(JSON.stringify({ data: more ? [tool, msg("m1", "OK 🌍 " + bearerToken.slice(0, 10))]
        : [msg("m2", bearerToken.slice(10) + " " + apiKey + " sk-synthetic Authorization: private")],
        has_more: more, last_id: more ? "m1" : "m2" }));
    } else res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const result = await run(async (target, init) => {
    const req = new Request(target, init);
    assert.equal(req.redirect, "manual");
    assert.equal(req.headers.get("openai-beta"), "agents=v1");
    assert.equal(req.headers.get("authorization"), "Bearer " + apiKey);
    const url = new URL(req.url);
    if (req.method === "POST") {
      const body = await req.json();
      assert.deepEqual(body.environment, { type: "none" });
      assert.deepEqual(body.agent.tools, [{ type: "mcp", server_label: "docs", required: true,
        connection_origin: "service", transport: { type: "http", server_url: "https://example.test/mcp",
          authorization: "Bearer " + bearerToken } }]);
      assert.equal(body.spend_control.limit, 100);
    }
    return fetch("http://127.0.0.1:" + addr.port + url.pathname + url.search, init);
  });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.usage, { inputTokens: 5000, cachedInputTokens: 1500, cacheWriteInputTokens: 0,
    outputTokens: 900, costUsdNanos: 64600000 });
  for (const type of ["tool.started", "tool.completed", "text", "budget.warning", "usage", "run.completed"]) {
    assert.equal(result.events.filter(e => e.type === type).length, 1);
  }
  assert.match(JSON.stringify(result), /OK 🌍/);
  for (const secret of [apiKey, bearerToken, "sk-synthetic", "private", "raw-argument", "A".repeat(256)]) {
    assert(!JSON.stringify(result).includes(secret));
  }
  assert.equal(paths.filter(p => p.startsWith("POST")).length, 1);
  assert.equal(paths.at(-1), "DELETE /v1/agents/sessions/sess_1");
});

test("cancel before and after ownership transfer cancels the turn and deletes exactly once", async () => {
  for (const early of [true, false]) {
    const ctrl = new AbortController();
    const calls: string[] = [];
    const result = await run(async (url, init) => {
      const req = new Request(url, init);
      calls.push(req.method);
      if (calls.length > 1) {
        if (req.method === "POST") assert.deepEqual(await req.json(), { events: [{ type: "agent.session.input.cancel" }] });
        return new Response(null, { status: 204 });
      }
      if (early) ctrl.abort();
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(data(created, started))); },
        pull() { if (!early) ctrl.abort(); },
      }));
    }, { ...context, signal: ctrl.signal });
    assert.equal(result.outcome, "cancelled");
    assert.deepEqual(calls, ["POST", "POST", "GET", "DELETE"]);
  }
});

test("provider cap, delayed usage and local cap stop with bounded cancellation", async () => {
  for (const end of [event("budget_reached", { session: { id: "sess_1" } }),
    event("turn.completed", { turn: { ...turn, usage: null } }), event("turn.failed", {
      turn: { ...turn, status: "failed", error: { code: "session_budget_exceeded" } } })]) {
    const calls: string[] = [];
    const result = await run(async (url, init) => {
      const req = new Request(url, init);
      calls.push(req.method);
      if (calls.length === 1) return new Response(data(created, started, end));
      if (req.method === "GET") return Response.json(turn);
      return new Response(null, { status: 204 });
    }, { ...context, config: { ...context.config, budget: { ...context.config.budget, maxUsd: 0.05 } } });
    assert.equal(result.outcome, "budget.exceeded");
    assert.equal(result.usage.costUsdNanos, 64600000);
    assert.equal(result.events.filter(e => e.type === "budget.exceeded").length, 1);
    assert.equal(calls.at(-1), "DELETE");
    assert.equal(calls.filter(c => c === "POST").length, 2);
  }
});

test("ambiguous create is never replayed and cleanup uses the persisted metadata selector", async () => {
  let key = "";
  const calls: string[] = [];
  const result = await run(async (url, init) => {
    const req = new Request(url, init);
    calls.push(req.method);
    if (!key) {
      key = (await req.json()).metadata.request_id;
      throw new Error(apiKey);
    }
    if (req.method === "GET") {
      assert.equal(new URL(req.url).searchParams.get("metadata[request_id]"), key);
      return Response.json({ data: [{ id: "sess_1", metadata: { request_id: key } }], has_more: false });
    }
    return new Response(null, { status: 404 });
  });
  assert.equal(result.outcome, "failed");
  assert(!JSON.stringify(result).includes(apiKey));
  assert.deepEqual(calls, ["POST", "GET", "POST", "DELETE"]);
});

test("framing bounds unfinished lines, ignores unknown events and preserves split UTF-8", () => {
  const feed = openaiFrames();
  const encoded = new TextEncoder().encode("event: future\ndata: garbage\n\n" + data({ ...created, extra: "🌍" }));
  assert.equal(Array.from(encoded).flatMap(byte => [...feed(Uint8Array.of(byte))]).length, 1);
  assert.throws(() => [...feed(new Uint8Array(1024 * 1024 + 1))]);
});

test("hosted shell requires explicit unrestricted policy, excludes commentary, and uses terminal counts once", async () => {
  const message = (id: string, phase: string) => event("turn.item.done", { item: { id, turn_id: turn.id, phase,
    role: "assistant", type: "message", content: [{ type: "output_text", text: phase }] } });
  const result = await run(async (url, init) => {
    const req = new Request(url, init);
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    const body = await req.json();
    assert.deepEqual(body.environment, { type: "openai_hosted", network: { access: "enabled" } });
    assert.deepEqual(body.agent.tools, []);
    return new Response(data(created, started, message("m1", "commentary"), message("m2", "final_answer"),
      event("turn.completed", { turn: { ...turn, usage: null }, usage })));
  }, { environment: { ...context.environment!, allowShell: true, egressMode: "unrestricted" },
    config: { ...context.config, allowShell: true, mcpServers: [] } });
  assert.equal(result.outcome, "completed");
  assert.equal(result.usage.costUsdNanos, 64600000);
  const answer = result.events.find(e => e.type === "text");
  assert(answer?.type === "text" && answer.text === "final_answer");
});

test("recovery retains an ambiguous request until the metadata index has settled", async () => {
  const adapter = new OpenAIManagedHarnessAdapter({ apiKey, fetch: async () => Response.json({ data: [], has_more: false }) });
  const close = (lookupUntil: number) => Effect.runPromise(Effect.isSuccess(
    adapter.closeSession("", undefined, true, undefined, { requestId: "req", lookupUntil })));
  assert.equal(await close(Date.now() + 10000), false);
  assert.equal(await close(Date.now() - 1), true);
});

test("budget settlement waits for terminal counts instead of charging an in-progress snapshot", async () => {
  let reads = 0;
  const result = await run(async (url, init) => {
    const req = new Request(url, init);
    if (req.url.endsWith("/sessions")) return new Response(data(created, started, event("budget_reached", {})));
    if (req.method === "GET") return Response.json(++reads === 1
      ? { ...turn, status: "in_progress", usage: { ...usage, input_tokens: 2000 } }
      : { ...turn, status: "failed" });
    return new Response(null, { status: 204 });
  });
  assert.equal(result.outcome, "budget.exceeded");
  assert.equal(reads, 2);
  assert.equal(result.usage.inputTokens, 5000);
});
