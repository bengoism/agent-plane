import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import type { NormalizedRunEvent, RunConfig } from "../src/contracts/index.ts";
import type { RunnerPolicy } from "../src/contracts/environments.ts";
import { GoogleManagedHarnessAdapter } from "../src/runner/google-managed-adapter.ts";
import { googleFrames } from "../src/runner/google-managed-sse.ts";
import type { GoogleSession, RunContext } from "../src/runner/harness.ts";

const config: RunConfig = {
  runId: "demo", harness: "google-managed", model: "gemini-4-hydrogen", containerProfile: "dev",
  prompt: "hello", allowShell: true, mcpServers: [], budget: { maxUsd: 1, softWarnUsd: 0.001, timeoutMs: 4000 },
};
const environment: RunnerPolicy = { imageRef: "dev", allowShell: true, allowedHosts: [],
  egressMode: "restricted", resourceTier: "standard-1" };
const usage = { total_input_tokens: 10194, total_cached_tokens: 2932, total_output_tokens: 48, total_thought_tokens: 80 };
const apiKey = "AIza" + "k".repeat(35);
const mcp = { name: "test_1", url: "https://example.test/mcp", bearerToken: "private-mark" };
const frame = (event_type: string, fields: unknown) => "data: " + JSON.stringify({ event_type, ...Object(fields) }) + "\r\n\r\n";
const created = frame("interaction.created", { interaction: { id: "turn", environment_id: "sandbox" } });
const end = (status = "completed") => frame("interaction.completed", { interaction: { id: "turn", usage, status } });
const begin = (index: number, type: string, extra = {}) => frame("step.start", { index, step: { type, ...extra } });
const delta = (text: string) => frame("step.delta", { index: 2, delta: { type: "text", text } });
const stop = (index: number) => frame("step.stop", { index, usage });
const run = async (fetch: typeof globalThis.fetch, overrides: Partial<RunContext> = {}) => {
  const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
  const adapter = new GoogleManagedHarnessAdapter({ apiKey, fetch });
  const result = await Effect.runPromise(Effect.scoped(adapter.run({ config, environment,
    trace: value => trace.push(value), ...overrides }, event => events.push(event))));
  return { events, result, trace };
};

test("reconnect replays complete steps once, drops partial text and never traces binary or split secrets", async () => {
  const calls: string[] = [];
  const prefix = created + ": heartbeat\n\nevent: future\ndata: not-json\n\n" +
    frame("future", { index: "unknown", usage: "unknown" }) +
    begin(0, "code_execution_call", { id: "tool", signature: "opaque" }) + stop(0) +
    begin(1, "code_execution_result", { call_id: "tool", result: apiKey }) + stop(1) + begin(2, "model_output");
  const { events, result, trace } = await run(async (url, init) => {
    const req = new Request(url, init);
    assert.equal(req.redirect, "manual");
    assert.equal(req.headers.get("x-goog-api-key"), apiKey);
    calls.push(req.method + " " + req.url.split("v1beta/")[1]);
    if (req.method === "DELETE") return new Response(null, { status: 404 });
    if (req.method === "POST") {
      const body = await req.json();
      assert.equal(body.environment.network, "disabled");
      assert.deepEqual(body.tools, [{ type: "code_execution" }]);
      assert.equal(body.agent_config.max_total_tokens, 133333);
      return new Response(prefix + delta("discard"));
    }
    const text = prefix + delta("done 🙂 private-") + delta("mark " + apiKey + " ") +
      delta("AIza" + "f".repeat(35)) + stop(2) + begin(3, "thought") +
      frame("step.delta", { index: 3, delta: { type: "thought_signature", data: "X".repeat(300000) } }) +
      frame("step.delta", { index: 3, delta: { type: "thought_summary", content: { type: "text", text: "ok" } } }) +
      stop(3) + end();
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(c) {
      for (let i = 0; i < bytes.length; i += 83) c.enqueue(bytes.slice(i, i + 83));
      c.close();
    } }));
  }, { secrets: [mcp.bearerToken] });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.usage, { inputTokens: 10194, cachedInputTokens: 2932, cacheWriteInputTokens: 0,
    outputTokens: 128, costUsdNanos: 7262 * 1500 + 2932 * 75 + 128 * 7500 });
  for (const type of ["tool.started", "tool.completed", "text", "thought", "budget.warning", "usage"]) {
    assert.equal(events.filter(e => e.type === type).length, 1);
  }
  assert.match(JSON.stringify(events), /done 🙂/);
  assert.doesNotMatch(JSON.stringify({ events, trace }), /discard|private-mark|AIza|opaque|XXXX|signature/);
  assert.deepEqual(calls, ["POST interactions", "GET interactions/turn?stream=true", "DELETE environments/sandbox",
    "DELETE interactions/turn"]);
});

test("restricted MCP-only run persists random credentials before setup, forbids shell and cleans on incomplete", async () => {
  const calls: string[] = [];
  let handle: GoogleSession | undefined;
  const { result, events, trace } = await run(async (target, init) => {
    const req = new Request(target, init);
    const path = req.url.split("v1beta/")[1]!;
    calls.push(path);
    if (path === "credentials") {
      const body = await req.json();
      assert.equal(body.token, mcp.bearerToken);
      assert.equal(body.id, handle?.credentialIds[0]);
    }
    if (path === "interactions") {
      const body = await req.json();
      assert.deepEqual(body.tools, [{ type: "mcp_server", name: mcp.name, url: mcp.url, credential: handle?.credentialIds[0] }]);
      assert.deepEqual(body.environment.network, { allowlist: [{ domain: "example.test" }] });
      assert.match(body.environment.sources[0].content, /deny/);
      assert.doesNotMatch(JSON.stringify(body), /private-mark|google_search|url_context/);
      return new Response(created + begin(2, "model_output") + delta(mcp.bearerToken) + stop(2) + end("incomplete"));
    }
    return Response.json({});
  }, {
    config: { ...config, allowShell: false, mcpServers: [mcp] },
    environment: { ...environment, allowShell: false, allowedHosts: ["example.test"] },
    onSession: (id, _, google) => Effect.sync(() => { handle = google; calls.push("save:" + id); }),
  });
  assert.equal(result.outcome, "budget.exceeded");
  assert.doesNotMatch(JSON.stringify({ events, trace, handle }), /private-mark/);
  assert.deepEqual(calls, ["save:", "credentials", "interactions", "save:turn"]);
  const adapter = new GoogleManagedHarnessAdapter({ apiKey, fetch: async target => {
    calls.push(String(target).split("v1beta/")[1]!);
    return Response.json({});
  } });
  await Effect.runPromise(adapter.closeSession("turn", undefined, true, handle));
  assert.deepEqual(calls.slice(4), ["interactions/turn/cancel", "environments/sandbox",
    "credentials/" + handle!.credentialIds[0], "interactions/turn"]);
});

test("timeout, signal and step budget close a stalled stream before cleanup", async () => {
  for (const mode of ["timeout", "cancelled", "budget.exceeded"]) {
    const calls: string[] = [];
    const controller = new AbortController();
    const { result } = await run(async (url, init) => {
      const path = String(url).split("v1beta/")[1];
      if (path === "interactions") return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(created + begin(0, "thought") + stop(0))); },
        cancel() { calls.push("close"); },
      }));
      calls.push(init!.method + " " + path);
      return Response.json({});
    }, { signal: controller.signal, trace: value => {
      if (mode === "cancelled" && JSON.stringify(value).includes("running")) controller.abort();
    }, config: { ...config, budget: { ...config.budget, timeoutMs: mode === "timeout" ? 80 : 2000,
      maxUsd: mode === "budget.exceeded" ? 0.002 : 1 } } });
    assert.equal(result.outcome, mode);
    assert.deepEqual(calls, ["close", "POST interactions/turn/cancel", "DELETE environments/sandbox", "DELETE interactions/turn"]);
  }
});

test("partial provisioning and invalid data fail closed, retention skips only interaction deletion", async () => {
  const paths: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    paths.push(init?.method + " " + String(url).split("v1beta/")[1]);
    return new Response(null, { status: init?.method === "POST" ? 500 : 204 });
  };
  const { result } = await run(fetch, { config: { ...config, mcpServers: [mcp] } });
  assert.equal(result.outcome, "failed");
  assert.match(paths.join(" "), /^POST credentials DELETE credentials\/[a-f0-9-]+$/);
  const adapter = new GoogleManagedHarnessAdapter({ apiKey, fetch, retainInteractions: true });
  await Effect.runPromise(adapter.closeSession("turn", undefined, false,
    { credentialIds: ["temp"], interactionIds: ["turn"], environmentId: "env" }));
  assert.deepEqual(paths.slice(2), ["DELETE environments/env", "DELETE credentials/temp"]);
  await assert.rejects(Effect.runPromise(adapter.closeSession("../escape")));
  assert.throws(() => [...googleFrames()(new Uint8Array(1024 * 1024 + 1))]);
});

test("an early cancel waits for credential or interaction ownership before deleting resources", async () => {
  for (const phase of ["credentials", "interactions"]) {
    const controller = new AbortController();
    const calls: string[] = [];
    const { result } = await run(async (url, init) => {
      const path = String(url).split("v1beta/")[1]!;
      if (path === phase) {
        controller.abort();
        await Effect.runPromise(Effect.sleep(50));
        assert(!init?.signal?.aborted);
        calls.push("created");
        return phase === "credentials" ? Response.json({}) :
          new Response(frame("interaction.created", { interaction: { id: "turn" } }));
      }
      calls.push(path.split("/").length === 2 ? path.split("/")[0]! : path);
      return Response.json({ environment_id: "sandbox" });
    }, { signal: controller.signal, config: phase === "credentials" ?
      { ...config, mcpServers: [mcp, { ...mcp, name: "second" }] } : config });
    assert.equal(result.outcome, "cancelled");
    assert.deepEqual(calls, phase === "credentials" ? ["created", "credentials", "credentials"] :
      ["created", "interactions/turn/cancel", "environments", "interactions"]);
  }
});

test("ambiguous creates and unresolved environments stay pending for recovery", async () => {
  const calls: string[] = [];
  const adapter = new GoogleManagedHarnessAdapter({ apiKey, fetch: async (target, init) => {
    calls.push(init!.method + " " + String(target).split("v1beta/")[1]);
    return new Response(null, { status: 404 });
  } });
  const google = { credentialIds: ["temp"], interactionIds: [], credentialSetupUntil: Date.now() + 60000 };
  await assert.rejects(Effect.runPromise(adapter.closeSession("", undefined, true, google)));
  await Effect.runPromise(adapter.closeSession("", undefined, true, { ...google, credentialSetupUntil: 1 }));
  await assert.rejects(Effect.runPromise(adapter.closeSession("turn", undefined, true)));
  assert.deepEqual(calls, ["DELETE credentials/temp", "DELETE credentials/temp", "POST interactions/turn/cancel",
    "GET interactions/turn"]);
});

test("failed credential deletion preserves the interaction used to recover a missing environment ID", async () => {
  const calls: string[] = [];
  let failed = false;
  const adapter = new GoogleManagedHarnessAdapter({ apiKey, fetch: async (target, init) => {
    const path = String(target).split("v1beta/")[1]!;
    calls.push(init!.method + " " + path);
    if (path === "credentials/temp" && !failed) {
      failed = true;
      return new Response(null, { status: 500 });
    }
    return Response.json({ environment_id: "sandbox" });
  } });
  const close = () => Effect.runPromise(adapter.closeSession("turn", undefined, true,
    { credentialIds: ["temp"], interactionIds: ["turn"] }));
  await assert.rejects(close());
  assert(!calls.includes("DELETE interactions/turn"));
  await close();
  assert.equal(calls.at(-1), "DELETE interactions/turn");
  assert.equal(calls.filter(c => c === "DELETE credentials/temp").length, 2);
});
