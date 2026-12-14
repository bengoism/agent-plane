import { Effect } from "effect";
import { StorageError } from "../src/errors.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AnthropicManagedHarnessAdapter } from "../src/runner/anthropic-managed-adapter.ts";
import type { NormalizedRunEvent, RunConfig } from "../src/contracts/index.ts";
import type { RunContext } from "../src/runner/harness.ts";

const apiKey = randomUUID();
const token = randomUUID();
const config: RunConfig = {
  runId: "demo", harness: "anthropic-managed", model: "claude-opus-5-5", containerProfile: "dev",
  prompt: "hello", budget: { maxUsd: 1, softWarnUsd: 0.0001, timeoutMs: 2000 },
  mcpServers: [{ name: "alpha", url: "https://example.test/mcp", bearerToken: token }],
};
const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4,
  cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 1 } };
const message = { id: "msg", type: "user.message", content: [], processed_at: null };
const idle = { id: "done", type: "session.status_idle", stop_reason: { type: "end_turn" } };
type Call = { path: string; method: string; body: unknown; headers: Headers; signal: AbortSignal };
function fixture(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const events: NormalizedRunEvent[] = [];
  const raw: unknown[] = [];
  const controller = new AbortController();
  const adapter = new AnthropicManagedHarnessAdapter({
    apiKey, agentId: "agent_test", environmentId: "env_test", pollMs: 1,
    fetch: async (url, init) => {
      const { pathname, search } = new URL(String(url));
      const call: Call = { path: pathname + search, method: init!.method!, headers: new Headers(init?.headers),
        body: init?.body && JSON.parse(String(init.body)), signal: init!.signal! };
      calls.push(call);
      const result = await respond(call);
      if (result instanceof Response) return result;
      if (result) return Response.json(result);
      if (pathname === "/v1/vaults") return Response.json({ id: "vlt_test" });
      if (pathname === "/v1/sessions") return Response.json({ id: "sesn_test" });
      if (pathname === "/v1/sessions/sesn_test") return Response.json({ usage });
      if (pathname.endsWith("/events") && call.method === "POST") return Response.json({ data: [message] });
      return Response.json({});
    },
  });
  function run(patch: Partial<RunContext> = {}) {
    return Effect.runPromise(adapter.run({ config, signal: controller.signal, trace: value => raw.push(value), ...patch },
      e => events.push(e)));
  }
  return { calls, events, raw, run, controller, adapter };
}

test("Managed Agents rejects redirects and cancels their bodies without forwarding credentials", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    let cancelled = false;
    const modes: RequestInit["redirect"][] = [];
    const adapter = new AnthropicManagedHarnessAdapter({
      apiKey, agentId: "agent", environmentId: "env",
      fetch: async (_, init) => {
        modes.push(init?.redirect);
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }),
          { status, headers: { location: "https://other.example.com/" } });
      },
    });
    assert(await Effect.runPromise(Effect.isFailure(adapter.closeSession("session"))));
    assert.deepEqual(modes, ["manual"]);
    assert(cancelled);
  }
});

test("Managed Agents vault, session cap, pagination, nullable tool events, cache pricing and same-session reply", async () => {
  const first = [
    { ...idle, id: "old" }, message, { id: "s", type: "session.status_running" },
    { id: "r", type: "session.status_rescheduled" }, { id: "a", type: "agent.thinking" },
    { id: "t", type: "agent.mcp_tool_use", session_thread_id: null, input: { token }, name: "inspect",
      processed_at: "2026-01-01T10:00:00Z", mcp_server_name: "alpha" },
  ];
  const second = [
    first.at(-1), { id: "tr", type: "agent.mcp_tool_result", mcp_tool_use_id: "t", is_error: null,
      processed_at: "2026-01-01T10:00:01Z", content: [{ type: "image", data: "A".repeat(500) }] },
    { id: "thread", type: "session.thread_created", session_thread_id: "one", agent_name: "review" },
    { id: "stop", type: "session.thread_status_idle", session_thread_id: "one", stop_reason: null },
    { id: "u", type: "session.usage", usage },
    { id: "text", type: "agent.message", content: [{ type: "text", text: "ok " + token + " " + apiKey }] }, idle,
  ];
  const { calls, events, raw, run, adapter } = fixture(call => {
    if (call.path.includes("page=two")) return { data: second };
    if (call.path.includes("events?")) return { data: first, next_page: "two" };
  });
  let handle = "";
  const result = await run({ onSession: (id, vault) => Effect.sync(() => { handle = [id, vault].join("/"); }) });
  assert.equal(handle, "sesn_test/vlt_test");
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.usage, { inputTokens: 21, outputTokens: 3, cachedInputTokens: 4,
    cacheWriteInputTokens: 7, costUsdNanos: 138800 });
  assert.equal(events.filter(e => e.type === "tool.started").length, 1);
  assert.equal(events.filter(e => e.type === "budget.warning").length, 1);
  assert(events.some(e => e.type === "tool.completed" && e.durationMs === 1000 && e.ok));
  assert(events.some(e => e.type === "subagent.completed"));
  assert(events.some(e => e.type === "text" && e.text.startsWith("ok")));
  assert.equal(raw.length, first.length + second.length - 1);
  for (const value of [apiKey, token, "AAAA"]) assert(!JSON.stringify({ raw, events }).includes(value));
  assert.deepEqual(calls.slice(0, 4).map(c => c.path), ["/v1/vaults", "/v1/vaults/vlt_test/credentials",
    "/v1/sessions", "/v1/sessions/sesn_test/events"]);
  assert(JSON.stringify(calls[1]!.body).includes(token));
  assert(!JSON.stringify(calls[2]!.body).includes(token));
  assert.match(JSON.stringify(calls[2]!.body), /"amount":"100"/);
  assert(calls.every(c => c.headers.get("x-api-key") === apiKey &&
    c.headers.get("anthropic-beta") === "managed-agents-2026-04-01"));
  const next = await run({ config: { ...config, prompt: "again" },
    session: { id: "sesn_test", vault: "vlt_test", usage: result.usage } });
  assert.equal(next.outcome, "completed");
  assert.equal(calls.filter(c => c.path === "/v1/sessions").length, 1);
  assert(calls.some(c => JSON.stringify(c.body)?.includes("again")));
  assert.equal(events.filter(e => e.type === "budget.warning").length, 1);
  await Effect.runPromise(adapter.closeSession("sesn_test", "vlt_test"));
  assert.equal(calls.at(-1)?.method, "DELETE");
});

test("empty page polls, budget snapshot stops and interrupts without waiting for idle", async () => {
  let polls = 0;
  const { calls, events, run } = fixture(c => {
    if (c.path.includes("events?")) return { data: ++polls === 1 ? [] : [message,
      { id: "u", type: "session.usage", usage: { input_tokens: 250000 } }] };
  });
  const result = await run();
  assert.equal(result.outcome, "budget.exceeded");
  assert.equal(result.usage.costUsdNanos, 1e9);
  assert.equal(events.filter(e => e.type === "budget.exceeded").length, 1);
  assert(calls.some(c => JSON.stringify(c.body)?.includes("user.interrupt")));
});

test("provider cap, abnormal idle, termination and invalid token snapshots fail closed", async () => {
  for (const [stop, expected] of [["budget_reached", "budget.exceeded"], ["requires_action", "failed"],
    ["terminated", "failed"], ["end_turn", "failed"]]) {
    const { run } = fixture(c => {
      if (c.path.includes("events?")) return { data: [message, stop === "terminated" ?
        { id: "last", type: "session.status_terminated" } : { ...idle, stop_reason: { type: stop } }] };
      if (stop === "end_turn" && c.method === "GET") return { usage: { input_tokens: -1 } };
    });
    assert.equal((await run()).outcome, expected);
  }
});

test("cancellation and timeout interrupt with a fresh signal, archive and delete vault", async () => {
  for (const cancel of [true, false]) {
    const f = fixture(c => {
      if (c.path.includes("events?")) {
        if (cancel) f.controller.abort();
        return { data: [] };
      }
    });
    const result = await f.run({ config: { ...config, budget: { ...config.budget, timeoutMs: cancel ? 2000 : 100 } } });
    assert.equal(result.outcome, cancel ? "cancelled" : "timeout");
    const interrupt = f.calls.find(c => JSON.stringify(c.body)?.includes("user.interrupt"));
    assert(interrupt && !interrupt.signal.aborted);
    assert(f.calls.some(c => c.path.endsWith("/archive")));
    assert.equal(f.calls.at(-1)?.method, "DELETE");
  }
});

test("failed credential creation revokes vault, missing provider setup never reaches prompts", async () => {
  const f = fixture(c => c.path.endsWith("credentials") ? new Response(token, { status: 400 }) : undefined);
  assert.equal((await f.run()).outcome, "failed");
  assert.equal(f.calls.at(-1)?.method, "DELETE");
  assert(!JSON.stringify(f.events).includes(token));
  await assert.rejects(f.run({ config: { ...config, model: "unknown" } }));
  const aborted = fixture(() => null);
  aborted.controller.abort();
  assert.equal((await aborted.run()).outcome, "cancelled");
  assert.equal(aborted.calls.length, 0);
});

test("vault recovery handle is durable before credentials, session handle before first prompt", async () => {
  const order: string[] = [];
  const f = fixture(call => {
    order.push(call.path);
    if (call.path.includes("events?")) return { data: [message, idle] };
  });
  const result = await f.run({
    onVault: vault => Effect.sync(() => { order.push(vault); }),
    onSession: session => Effect.sync(() => { order.push(session); }),
  });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(order.slice(0, 6), ["/v1/vaults", "vlt_test", "/v1/vaults/vlt_test/credentials",
    "/v1/sessions", "sesn_test", "/v1/sessions/sesn_test/events"]);
});

test("no credentials sent if recording a new vault fails", async () => {
  const f = fixture(() => null);
  const result = await f.run({ onVault: () => Effect.fail(new StorageError()) });
  assert.equal(result.outcome, "failed");
  assert.deepEqual(f.calls.map(c => c.method), ["POST", "DELETE"]);
});

test("timestamp cursor advances on a no-MCP session and final snapshot enforces the limit", async () => {
  let first = true;
  const f = fixture(call => {
    if (call.path.includes("events?")) {
      if (!first) return { data: [idle] };
      first = false;
      return { data: [message, { id: "call", type: "agent.tool_use", processed_at: "2026-01-01T10:00:00Z" },
        { id: "result", type: "agent.tool_result", tool_use_id: "unseen", is_error: true }] };
    }
    if (call.method === "GET") return { usage: { output_tokens: 50000 } };
  });
  const result = await f.run({ config: { ...config, mcpServers: [] } });
  assert.equal(result.outcome, "budget.exceeded");
  assert(f.calls.some(c => c.path.includes("created_at%5Bgte%5D=")));
  assert(f.events.some(e => e.type === "tool.completed" && !e.ok));
  assert.equal(f.calls[0]?.path, "/v1/sessions");
});

test("idempotent cleanup handles absent vault, archive without content and rejected interrupt", async t => {
  const mock = t.mock.method(globalThis, "fetch", async (url: string) =>
    new Response(null, { status: url.endsWith("archive") ? 204 : 404 }));
  const adapter = new AnthropicManagedHarnessAdapter({ apiKey, agentId: "agent", environmentId: "env" });
  await Effect.runPromise(adapter.closeSession("sesn_test", "vlt_test", true));
  assert.equal(mock.mock.callCount(), 3);
});

test("unknown idle reason and cleanup errors surface a failed result without leaking API details", async () => {
  const f = fixture(c => {
    if (c.path.includes("events?")) return { data: [message, { ...idle, stop_reason: null }] };
    if (c.path.endsWith("archive")) return new Response(token, { status: 500 });
  });
  assert.equal((await f.run()).outcome, "failed");
  assert(!JSON.stringify(f.events).includes(token));
  await assert.rejects(f.run({ config: { ...config, mcpServers: [{ ...config.mcpServers[0]!, headers: { Test: "x" } }] } }));
});

test("credential failure with a durable handle leaves cleanup to the control plane", async () => {
  const f = fixture(c => c.path.endsWith("credentials") ? new Response(null, { status: 400 }) : undefined);
  let handle = "";
  assert.equal((await f.run({ onVault: vault => Effect.sync(() => { handle = vault; }) })).outcome, "failed");
  assert.equal(handle, "vlt_test");
  assert.equal(f.calls.length, 2);
});

test("cancellation during durable registration transfers cleanup ownership exactly once", async () => {
  for (const stage of ["onVault", "onSession"] as const) {
    const f = fixture(() => null);
    let saved = false;
    const result = await f.run({
      [stage]: () => Effect.gen(function*() {
        f.controller.abort();
        yield* Effect.yieldNow;
        saved = true;
      }),
    });
    assert(saved);
    assert.equal(result.outcome, "cancelled");
    assert.deepEqual(f.calls.map(c => c.path), stage === "onVault" ? ["/v1/vaults"] : [
      "/v1/vaults", "/v1/vaults/vlt_test/credentials", "/v1/sessions",
    ]);
  }
});

test("Managed thread IDs scope messages, thinking and both ends of a tool call", async () => {
  const thread = { session_thread_id: "side" };
  const { run, events } = fixture(c => c.path.includes("events?") ? { data: [message,
    { id: "t", type: "session.thread_created", ...thread },
    { id: "a", type: "agent.thinking", ...thread },
    { id: "b", type: "agent.tool_use", ...thread, name: "inspect" },
    { id: "c", type: "agent.tool_result", tool_use_id: "b" },
    { id: "d", type: "agent.message", ...thread, content: [{ type: "text", text: "side answer" }] },
    { id: "e", type: "session.thread_status_idle", ...thread }, idle,
  ] } : undefined);
  assert.equal((await run()).outcome, "completed");
  assert.deepEqual(events.flatMap(e => "parentCallId" in e && e.parentCallId === "side" ? [e.type] : []),
    ["thought", "tool.started", "tool.completed", "text"]);
});
