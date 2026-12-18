import { OpenAIManagedHarnessAdapter } from "../src/runner/openai-managed-adapter.ts";
import { GoogleManagedHarnessAdapter } from "../src/runner/google-managed-adapter.ts";
import { checkAssets } from "./ui-assets.ts";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HarnessError, StorageError } from "../src/errors.ts";
import { ControlPlaneStore, TraceBlobStore } from "../src/storage/index.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:http";
import { Harness, type HarnessAdapter, type RunContext, type Emit } from "../src/runner/harness.ts";
import type { EventBody, NormalizedRunEvent } from "../src/contracts/index.ts";
import { emptyUsage } from "../src/runner/meter.ts";
import { AnthropicManagedHarnessAdapter } from "../src/runner/anthropic-managed-adapter.ts";
import { ClaudeSdkHarnessLayer } from "../src/runner/claude-sdk-adapter.ts";
import { createContainerServer } from "../src/runner/container-server.ts";
import { HttpContainerHarnessLayer, runnerTransport } from "../src/runner/http-container-harness.ts";
import { NodeWebhooks } from "../src/server/webhooks.ts";
import { ControlPlane, recover } from "../src/server/control-plane.ts";
import { createControlServer } from "../src/server/http.ts";
import { encryptionKey, randomSecret, seal } from "../src/storage/crypto.ts";
import { hash, type Options } from "../src/server/config.ts";
import { LocalStore, LocalBlobs } from "../src/storage/local-store.ts";

const spec = {
  harness: "codex", model: "gpt-6.3-astra", prompt: "hello", evalGroupId: "pair",
  budget: { maxUsd: 1, softWarnUsd: 0.4, timeoutMs: 5000 },
};
const managed = { ...spec, harness: "anthropic-managed", model: "claude-opus-5-5" };
const usage = { ...emptyUsage(), inputTokens: 62500, costUsdNanos: 500000000 };
const secrets = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const unsafe = ["alpha_run_synthetic", "beta_run_synthetic", "sk-fake", "A".repeat(300), ...secrets,
  "Bearer opaque", "Authorization: Basic private", "x-api-key=hidden-value"].join("\n");

const execute = Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
  const { config } = ctx;
  const { runId, prompt } = config;
  const send = (body: EventBody) => emit({ runId, ts: "", seq: 1, ...body });
  ctx.trace?.({ type: "raw.test", text: unsafe, nested: { apiKey: "unlisted", authorization: "opaque" } });
  send({ type: "thought", text: unsafe });
  send({ type: "tool.started", callId: "t", tool: "inspect" });
  send({ type: "tool.completed", callId: "t", tool: "inspect", durationMs: 42, ok: true });
  if (prompt === "fail") throw new Error(unsafe);
  if (prompt === "wait") yield* Effect.never;
  send({ type: "text", text: "Result for " + prompt });
  send({ type: "usage", usage });
  return { runId, outcome: "completed" as const, durationMs: 42, usage };
});

async function setup(t: TestContext, local = false, run: HarnessAdapter["run"] = execute, limits?: Options["limits"]) {
  const directory = await mkdtemp(join(tmpdir(), "plane-test-"));
  const store = new LocalStore(directory);
  const blobs = new LocalBlobs(directory);
  const alpha = secrets[0]!, beta = randomUUID(), admin = secrets[1]!;
  const managedAdapter: HarnessAdapter = { kind: "anthropic-managed", run };
  const key = await Effect.runPromise(encryptionKey(randomSecret().toString("hex")));
  for (const [slug, apiKey] of [["alpha", alpha], ["beta", beta]] as const) {
    await Effect.runPromise(store.saveProject({
      id: slug, slug, name: slug, defaultProfile: slug === "alpha" ? "dev" : "minimal", status: "active",
      apiKeyHash: hash(apiKey), apiKeyPrefix: "", mcpUrls: ["https://example.test/mcp"], webhookUrl: null,
      webhookSecretEnc: await Effect.runPromise(seal(key, slug, "webhook_secret", secrets[2]!)),
      monthlyBudgetNanos: null, monthSpendNanos: 0, providerKeysEnc: null, revision: 0, createdAt: "", updatedAt: "",
      providers: { codexByok: false, geminiByok: false, anthropicByok: false, anthropicManaged: false },
    }));
  }
  const options: Options = { encryptionKey: key, allowLocalWebhooks: local, limits,
    platform: { codexApiKey: randomUUID(), anthropicApiKey: randomUUID() },
    adapters: { codex: Layer.succeed(Harness, { kind: "codex", run }) }, managed: Layer.succeed(Harness, managedAdapter),
    adminToken: local ? undefined : admin, localInspector: local };
  const app = await createControlServer(options,
    Layer.merge(Layer.succeed(ControlPlaneStore, store), Layer.succeed(TraceBlobStore, blobs)));
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const addr = app.server.address();
  assert(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  t.after(async () => {
    await app.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = (path: string, key: string = alpha, data?: unknown, headers = {}) => fetch(base + path, {
    method: data === undefined ? "GET" : "POST", body: JSON.stringify(data),
    headers: { ...(key ? { authorization: "Bearer " + key } : {}), "content-type": "application/json", ...headers },
    signal: AbortSignal.timeout(6000),
  });
  async function start(input: unknown = spec, key: string = alpha) {
    const response = await call("/v1/runs", key, input);
    assert.equal(response.status, 202);
    const { runId } = await response.json() as { runId: string };
    return "/v1/runs/" + runId;
  }
  async function events(path: string, after = 0, key: string = alpha) {
    const result = await call(path + "/events", key, undefined, { "Last-Event-ID": String(after) });
    assert.equal(result.status, 200);
    return (await result.text()).split("\n").filter(l => l.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)) as NormalizedRunEvent);
  }
  return { base, call, start, events, store, blobs, options, directory, alpha, beta, admin, managedAdapter, app };
}

test("project auth covers every run path, filters and eval groups, separate admin identity", async t => {
  const { call, start, events, admin, alpha, beta } = await setup(t);
  assert.equal((await call("/healthz", "")).status, 200);
  const path = await start({ ...spec, prompt: "wait" });
  for (const key of ["", "invalid", admin]) assert.equal((await call("/v1/runs", key)).status, 401);
  for (const suffix of ["", "/events", "/trace"]) assert.equal((await call(path + suffix, beta)).status, 404);
  for (const action of ["cancel", "messages"]) assert.equal((await call(path + "/" + action, beta, {})).status, 404);
  for (const route of ["/ui", "/ui/app.js", "/v1/admin/runs", "/v1/admin/evals/pair"]) {
    assert.equal((await call(route, alpha)).status, 401);
    assert.equal((await call(route, admin)).status, 200);
  }
  assert.equal((await call("/v1/runs?project=alpha", beta)).status, 400);
  assert.deepEqual(await (await call("/v1/evals/pair", beta)).json(), { evalGroupId: "pair", runs: [] });
  assert.equal((await call(path + "/cancel", alpha, {})).status, 202);
  const last = (await events(path)).at(-1);
  assert(last?.type === "run.completed" && last.outcome === "cancelled");
  assert.equal((await call(path + "/cancel", alpha, {})).status, 409);
});

test("strict bodies, filter validation, literal and mapped localhost rejection", async t => {
  const { call, alpha } = await setup(t);
  for (const patch of [
    { model: managed.model }, { harness: "claude-sdk" }, { profile: "other" }, { prompt: " " },
    { runId: "provided" }, { project: "beta" }, { evalGroupId: "../" }, { budget: { ...spec.budget, maxUsd: 0.1 } },
    { webhookUrl: "https://127.1" }, { webhookUrl: "https://[::ffff:7f00:1]/" },
    { mcpServers: [{ name: "tool", url: "http://127.0.0.1:8787", bearerToken: randomUUID() }] },
    { budget: { ...spec.budget, maxUsd: 0.5000000001 } },
  ]) assert.equal((await call("/v1/runs", alpha, { ...spec, ...patch })).status, 400);
  for (const query of ["limit=0", "limit=-1", "harness=unknown", "status=done", "other=x"]) {
    assert.equal((await call("/v1/runs?" + query)).status, 400);
  }
});

test("live SSE replay resumes without gaps, duplicate events or waiting for terminal runs", async t => {
  const { call, start, events, alpha } = await setup(t);
  const path = await start({ ...spec, prompt: "wait" });
  const stream = await call(path + "/events");
  assert.match(stream.headers.get("content-type")!, /event-stream/);
  const reader = stream.body!.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /^id: 1\ndata: .*run.started/);
  await reader.cancel();
  const live = events(path, 1);
  assert.equal((await call(path + "/messages", alpha, { text: "no" })).status, 409);
  await call(path + "/cancel", alpha, {});
  const tail = await live;
  const all = await events(path);
  assert.deepEqual(tail, all.slice(1));
  assert.deepEqual(all.map(e => e.seq), all.map((_, i) => i + 1));
  assert.equal(all.at(-1)?.type, "run.completed");
  assert.deepEqual(await events(path, all.length), []);
  for (const cursor of ["bad", "-1", "999"]) {
    assert.equal((await call(path + "/events", alpha, undefined, { "last-event-id": cursor })).status, 400);
  }
});

test("finished turns clear credentials and restore MCP with fresh provider keys after rotation", async t => {
  const turns: RunContext[] = [];
  const keys: (string | undefined)[] = [];
  const mcp = { name: "demo", url: "https://example.test/mcp", bearerToken: randomUUID(), headers: { "X-Test": randomUUID() } };
  const f = await setup(t, false, Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
    turns.push(ctx);
    keys.push(ctx.apiKey);
    assert.deepEqual(ctx.config.mcpServers, [mcp]);
    assert(ctx.config.prompt.includes("https://example.test/?page=1"));
    assert(ctx.secrets?.includes(ctx.apiKey!) && ctx.secrets.includes(mcp.bearerToken) && ctx.secrets.includes(mcp.headers["X-Test"]));
    ctx.trace?.({ text: ctx.config.prompt });
    return yield* execute(ctx, emit);
  }));
  const first = f.options.platform!.codexApiKey!;
  const path = await f.start({ ...spec, prompt: "https://example.test/?page=1 echo " + first,
    mcpServers: [mcp], budget: { ...spec.budget, maxUsd: 2 } });
  const check = async (index: number) => {
    const events = await f.events(path);
    const last = events.at(-1);
    assert(last?.type === "run.completed" && last.outcome === "completed");
    const trace = gunzipSync(await (await f.call(path + "/trace")).arrayBuffer()).toString();
    assert(!JSON.stringify(events).includes(first));
    assert(!trace.includes(first));
    const ctx = turns[index]!;
    assert.equal(ctx.apiKey, "");
    assert.deepEqual(ctx.secrets, []);
    assert.deepEqual(ctx.config.mcpServers, []);
    assert.equal(ctx.config.prompt, "");
  };
  await check(0);
  const next = randomUUID();
  f.options.platform!.codexApiKey = next;
  assert.equal((await f.call(path + "/messages", f.alpha, { text: "again" })).status, 202);
  await check(1);
  assert.deepEqual(keys, [first, next]);
});

test("idle limit evicts the least recently completed session and expiry closes hosted sessions", async t => {
  const f = await setup(t, false, Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
    if (ctx.config.harness === "anthropic-managed") yield* ctx.onSession!(ctx.config.runId, "vault");
    return yield* execute(ctx, emit);
  }));
  const closed: string[] = [];
  f.managedAdapter.closeSession = id => Effect.sync(() => { closed.push(id); });
  const layer = ControlPlane.layer(f.options).pipe(Layer.provideMerge(Layer.mergeAll(NodeWebhooks,
    Layer.succeed(ControlPlaneStore, f.store), Layer.succeed(TraceBlobStore, f.blobs))));
  await Effect.runPromise(Effect.gen(function*() {
    const plane = yield* ControlPlane;
    const project = (yield* f.store.projects({ slug: "alpha" }))[0]!;
    const start = Effect.fnUntraced(function*(input = spec) {
      const id = yield* plane.start(project, f.alpha, input);
      yield* plane.idle;
      return id;
    });
    const resume = (id: string) => plane.message(project, f.alpha, id, "again");
    const oldest = yield* start(managed);
    const second = yield* start(managed);
    for (let i = 0; i < 62; i++) yield* start();
    yield* TestClock.adjust("1 hour");
    yield* resume(oldest);
    yield* plane.idle;
    yield* start();
    assert.deepEqual(closed, [second]);
    assert(yield* Effect.isFailure(resume(second)));
    yield* TestClock.adjust("23 hours");
    assert.deepEqual(closed, [second]);
    yield* TestClock.adjust("1 hour");
    assert.deepEqual(closed, [second, oldest]);
    assert(yield* Effect.isFailure(resume(oldest)));
    assert.deepEqual(yield* f.store.handles(), []);
  }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())));
});

test("multi-turn reuses context, aggregates time, trace and exact cost, stops at equality", async t => {
  const { call, start, events, alpha, directory } = await setup(t);
  const path = await start();
  const first = await events(path);
  assert.equal((await call(path + "/messages", alpha, { text: "again" })).status, 202);
  const all = await events(path);
  assert.deepEqual(all.slice(0, first.length), first);
  assert.equal(all.filter(e => e.type === "budget.warning").length, 1);
  assert.equal(all.filter(e => e.type === "budget.exceeded").length, 1);
  const result = await (await call(path)).json();
  assert.equal(result.costUsd, "1.000000000");
  assert.equal(result.status, "budget_exceeded");
  assert.match(result.finalText, /hello[\s\S]*again/);
  assert.equal(result.toolCalls, 2);
  assert.equal((await call(path + "/messages", alpha, { text: "again" })).status, 409);
  const trace = gunzipSync(await (await call(path + "/trace")).arrayBuffer()).toString();
  assert.equal(trace.trim().split("\n").length, 2);
  const persisted = new LocalStore(directory);
  try { assert.deepEqual(await Effect.runPromise(persisted.events(result.id, 0)), all); }
  finally { persisted.close(); }
});

test("credentials, images and nested secrets stay out of SQLite, events, traces and failures", async t => {
  const { call, start, events, store } = await setup(t);
  const path = await start({ ...spec, metadata: { nested: [{ apiKey: "unlisted", text: unsafe }] },
    mcpServers: [{ name: "mcp", bearerToken: secrets[3], url: "https://example.test/mcp" }] });
  const all = await events(path);
  const failed = await start({ ...spec, prompt: "fail",
    mcpServers: [{ name: "mcp", bearerToken: secrets[3], url: "https://example.test/mcp" }] });
  const errors = await events(failed);
  assert(errors.some(e => e.type === "error"));
  const trace = gunzipSync(await (await call(path + "/trace")).arrayBuffer()).toString();
  assert.match(trace, /raw.test/);
  const data = JSON.stringify([trace, all, errors, await Effect.runPromise(store.list({}))]);
  assert.match(data, /redacted/);
  for (const value of [...secrets, "alpha_run_", "beta_run_", "sk-fake", "AAAA", "opaque", "private", "unlisted", "hidden-value"]) {
    assert(!data.includes(value), value);
  }
});

test("admin index, project filters and eval comparison include both harnesses", async t => {
  const { call, start, events, admin, beta } = await setup(t);
  await events(await start());
  await events(await start(managed));
  await events(await start(spec, beta), 0, beta);
  const { runs } = await (await call("/v1/evals/pair")).json();
  assert.deepEqual(runs.map((r: { harness: string }) => r.harness), ["anthropic-managed", "codex"]);
  assert.equal(runs[0].toolCalls, 1);
  assert.equal(runs[0].finalText, "Result for hello");
  assert.equal(runs[1].costUsd, "0.500000000");
  assert.equal((await (await call("/v1/admin/runs", admin)).json()).runs.length, 3);
  assert.equal((await (await call("/v1/admin/runs?project=beta", admin)).json()).runs.length, 1);
  const filtered = await call("/v1/runs?status=completed&harness=codex&evalGroupId=pair&limit=1");
  assert.equal((await filtered.json()).runs[0].harness, "codex");
});

test("self-host serves only authenticated inspector assets under strict CSP", async t => {
  const { base, admin } = await setup(t);
  await checkAssets((path, authorization) => fetch(base + path, { headers: authorization ? { authorization } : {} }), admin);
});

test("loopback inspector rejects foreign origins, project credentials and cross-site POST", async t => {
  const { call, alpha } = await setup(t, true);
  assert.equal((await call("/ui", alpha)).status, 401);
  assert.equal((await call("/ui", "", undefined, { origin: "https://example.test" })).status, 403);
  assert.equal((await call("/v1/admin/runs/test/cancel", "", {})).status, 403);
  const page = await call("/ui", "");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.doesNotMatch(await page.text(), /<style|style=|<script>/);
  assert.doesNotMatch(await (await call("/ui/app.js", "")).text(), /innerHTML|document.write|eval\(/);
});

test("warning, completion, exceeded and failure reach the configured webhook", async t => {
  const types: string[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    types.push(JSON.parse(body).type);
    res.end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => { receiver.close(); });
  const addr = receiver.address();
  assert(addr && typeof addr !== "string");
  const webhookUrl = "http://127.0.0.1:" + addr.port;
  const { start, events } = await setup(t, true);
  await events(await start({ ...spec, webhookUrl, budget: { ...spec.budget, maxUsd: 0.5 } }));
  await events(await start({ ...spec, webhookUrl, prompt: "fail" }));
  await t.waitFor(() => assert.equal(types.length, 4), { timeout: 3000 });
  assert.deepEqual(types.sort(), ["budget.exceeded", "budget.warning", "run.completed", "run.failed"]);
});

test("a failed terminal write recovers from the durable sequence and ends SSE", async t => {
  const { store, start, events, call } = await setup(t);
  const append = store.append.bind(store);
  let failed = false;
  store.append = (run, event) => {
    if (!failed && event.type === "run.completed") {
      failed = true;
      return Effect.fail(new StorageError());
    }
    return append(run, event);
  };
  const path = await start();
  const last = (await events(path)).at(-1);
  assert(last?.type === "run.completed" && last.outcome === "failed");
  assert.equal((await (await call(path)).json()).status, "failed");
});

test("cancel during trace commit is rejected once the runner has finished", async t => {
  const { start, blobs, call, alpha, events } = await setup(t);
  const block = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  blobs.put = () => Effect.promise(async () => { started.resolve(); await block.promise; });
  const path = await start();
  await started.promise;
  try { assert.equal((await call(path + "/cancel", alpha, {})).status, 409); }
  finally { block.resolve(); }
  assert.equal((await events(path)).at(-1)?.type, "run.completed");
});

test("managed sessions persist private cleanup handles and recover across a process restart", async t => {
  const f = await setup(t, false, Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
    yield* ctx.onVault!("vlt_test");
    yield* ctx.onSession!("sesn_test", "vlt_test");
    return yield* execute(ctx, emit);
  }));
  const path = await f.start(managed);
  await f.events(path);
  const run = await (await f.call(path)).json();
  assert.equal(run.externalSessionId, "sesn_test");
  assert(!JSON.stringify(run).includes("vlt_test"));
  const reopened = new LocalStore(f.directory);
  const calls: unknown[] = [];
  f.managedAdapter.closeSession = (...args) => Effect.sync(() => { calls.push(args); });
  try {
    assert.equal((await Effect.runPromise(reopened.handles())).length, 1);
    await Effect.runPromise(recover(f.options).pipe(Effect.provideService(ControlPlaneStore, reopened)));
    assert.deepEqual(calls, [["sesn_test", "vlt_test", true]]);
    assert.deepEqual(await Effect.runPromise(reopened.handles()), []);
  } finally { reopened.close(); }
});

test("failed provisioning revokes the stored vault before publishing a failed run", async t => {
  const f = await setup(t, false, Effect.fnUntraced(function*(ctx: RunContext) {
    yield* ctx.onVault!("vlt_partial");
    throw new Error("session setup failed");
  }));
  const calls: unknown[] = [];
  f.managedAdapter.closeSession = (...args) => Effect.sync(() => { calls.push(args); });
  const path = await f.start(managed);
  await f.events(path);
  assert.deepEqual(calls, [["", "vlt_partial", true]]);
  assert.deepEqual(await Effect.runPromise(f.store.handles()), []);
  assert.equal((await (await f.call(path)).json()).status, "failed");
});

test("HTTP → managed session → follow-up → interrupt keeps one session, one meter and no vault", async t => {
  const { call, start, events, alpha, options, store } = await setup(t);
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  let turn = 0;
  const snapshot = { input_tokens: 100, output_tokens: 10 };
  options.managed = AnthropicManagedHarnessAdapter.layer({
    apiKey: randomUUID(), agentId: "agent_test", environmentId: "env_test", pollMs: 5,
    fetch: async (target, init) => {
      const { pathname } = new URL(String(target));
      const body = JSON.parse(String(init?.body ?? "{}"));
      const type = body.events?.[0]?.type;
      calls.push(type ?? init!.method + " " + pathname);
      if (pathname === "/v1/vaults") return Response.json({ id: "vlt_test" });
      if (pathname === "/v1/sessions") return Response.json({ id: "sesn_test" });
      if (pathname === "/v1/sessions/sesn_test") return Response.json({ usage: snapshot });
      if (type === "user.message") {
        turn++;
        return Response.json({ data: [{ id: "m" + turn, type }] });
      }
      if (init!.method === "GET") {
        const data = [
          { type: "user.message", id: "m1" },
          { type: "agent.message", id: "a1", content: [{ type: "text", text: "First" }] },
          { type: "session.status_idle", id: "i1", stop_reason: { type: "end_turn" } },
        ];
        if (turn === 2) {
          started.resolve();
          return Response.json({ data: [...data, { type: "user.message", id: "m2" },
            { type: "session.usage", id: "u", usage: { ...snapshot, output_tokens: 20 } }] });
        }
        return Response.json({ data });
      }
      return Response.json({});
    },
  });
  const path = await start({ ...managed, mcpServers: [
    { name: "alpha", url: "https://example.test/mcp", bearerToken: randomUUID() },
  ] });
  const first = await events(path);
  assert.equal(first.filter(e => e.type === "text").length, 1);
  assert.equal((await call(path + "/messages", alpha, { text: "second" })).status, 202);
  await started.promise;
  await t.waitFor(async () => assert.equal((await (await call(path)).json()).usage.outputTokens, 20));
  assert.equal((await call(path + "/cancel", alpha, {})).status, 202);
  const next = await events(path, first.length);
  assert(!next.some(e => e.type === "text"));
  const summary = next.at(-1);
  assert(summary?.type === "run.completed" && summary.outcome === "cancelled");
  assert.equal(summary.usage.costUsdNanos, 800000);
  assert.equal(calls.filter(c => c === "POST /v1/sessions").length, 1);
  assert.equal(calls.filter(c => c === "user.message").length, 2);
  assert.deepEqual(calls.slice(-3), ["user.interrupt", "POST /v1/sessions/sesn_test/archive", "DELETE /v1/vaults/vlt_test"]);
  assert.deepEqual(await Effect.runPromise(store.handles()), []);
});

test("shutdown awaits scoped harness cleanup and persists cancellation even with a live SSE client", async t => {
  const order: string[] = [];
  const { app, start, call, store } = await setup(t, false, () => Effect.gen(function*() {
    yield* Effect.acquireRelease(Effect.sync(() => order.push("start")),
      () => Effect.sleep(10).pipe(Effect.andThen(Effect.sync(() => { order.push("released"); }))));
    return yield* Effect.never;
  }));
  const path = await start();
  await t.waitFor(() => assert(order.length > 0));
  const response = await call(path + "/events");
  assert.equal(response.status, 200);
  await app.close();
  assert.deepEqual(order, ["start", "released"]);
  const run = await Effect.runPromise(store.get(path.split("/").at(-1)!));
  assert.equal(run?.status, "cancelled");
  assert.equal(run?.lastSeq, 2);
});

test("SSE disconnect interrupts a blocked store read and leaves the worker running", async t => {
  const { start, call, store } = await setup(t);
  const path = await start({ ...spec, prompt: "wait" });
  let reading = false, released = false;
  store.events = () => Effect.gen(function*() {
    reading = true;
    return yield* Effect.never.pipe(Effect.ensuring(Effect.sync(() => { released = true; })));
  });
  const response = await call(path + "/events");
  await t.waitFor(() => assert(reading));
  await response.body!.cancel();
  await t.waitFor(() => assert(released));
  assert.equal((await (await call(path)).json()).status, "running");
});

test("control plane enforces the deadline on a plug-in and awaits its scoped release", async t => {
  let released = false;
  const { start, events } = await setup(t, false, () => Effect.gen(function*() {
    yield* Effect.addFinalizer(() => Effect.sync(() => { released = true; }));
    return yield* Effect.never;
  }));
  const path = await start({ ...spec, budget: { ...spec.budget, timeoutMs: 100 } });
  const last = (await events(path)).at(-1);
  assert(last?.type === "run.completed" && last.outcome === "timeout");
  assert(released);
});

test("HTTP hides schema inputs, storage failures and unexpected defects", async t => {
  const { call, alpha, store } = await setup(t);
  const invalid = await call("/v1/runs", alpha, { ...spec, budget: { ...spec.budget, extra: unsafe } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "Invalid request" });
  for (const failure of [Effect.fail(new StorageError()), Effect.die(new Error(unsafe))]) {
    store.list = () => failure;
    const response = await call("/v1/runs");
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal error" });
  }
});

test("HTTP preserves request size, content type, signing and availability errors", async t => {
  const { call, alpha, options, store } = await setup(t, true);
  const post = (body: unknown, headers = {}) => call("/v1/runs", alpha, body, headers);
  const check = async (response: Response, status: number, error: string) => {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  };
  await check(await post(spec, { "content-type": "text/plain" }), 415, "Expected JSON");
  await check(await post({ ...spec, prompt: "x".repeat(512_000) }), 413, "Request too large");
  const hook = { ...spec, webhookUrl: "https://10.0.0.1" };
  await check(await post(hook), 400, "Invalid webhook destination");
  const [project] = await Effect.runPromise(store.projects());
  await Effect.runPromise(store.saveProject({ ...project!, webhookSecretEnc: null }));
  await check(await post(hook), 400, "Webhook signing unavailable");
  delete options.platform!.codexApiKey;
  await check(await post(spec), 422, "Missing provider credentials for this harness");
});

test("simultaneous launches cannot both consume the last monthly allocation", async t => {
  const { call, admin, alpha, base } = await setup(t);
  const response = await fetch(new URL("/v1/projects/alpha", base), {
    method: "PATCH", headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ monthlyBudgetUsd: 1 }),
  });
  assert.equal(response.status, 200);
  const submit = () => call("/v1/runs", alpha, { ...spec, prompt: "wait" });
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.map(r => r.status).sort(), [202, 402]);
  const { runId } = await results.find(r => r.status === 202)!.json();
  assert.equal((await call("/v1/runs/" + runId + "/cancel", alpha, {})).status, 202);
});

test("managed identity changes wait for active jobs and release idle resources under the original identity", async t => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const f = await setup(t, false, Effect.fnUntraced(function*(ctx: RunContext, emit: Emit) {
    yield* ctx.onSession!("hosted", "vault");
    started.resolve();
    yield* Effect.promise(() => finish.promise);
    return yield* execute(ctx, emit);
  }));
  const released: string[] = [];
  f.managedAdapter.closeSession = (id, vault) => Effect.suspend(() => {
    released.push(id + "/" + vault);
    return released.length === 1 ? Effect.fail(new HarnessError()) : Effect.void;
  });
  const path = await f.start(managed);
  await started.promise;
  const change = () => fetch(f.base + "/v1/projects/alpha", {
    method: "PATCH", headers: { authorization: "Bearer " + f.admin, "content-type": "application/json" },
    body: JSON.stringify({ providerKeys: { managedEnvironmentId: "new_environment" } }),
  });
  try { assert.equal((await change()).status, 409); }
  finally { finish.resolve(); }
  await f.events(path);
  assert.equal((await change()).status, 409);
  assert.equal((await Effect.runPromise(f.store.handles("alpha"))).length, 1);
  assert.deepEqual(await Effect.runPromise(f.store.handles("beta")), []);
  const id = path.split("/").at(-1)!;
  assert.deepEqual(await Effect.runPromise(f.store.events(id, 0, "beta")), []);
  assert(await Effect.runPromise(Effect.isFailure(f.store.saveHandle({ runId: id, session: "other" }, "beta"))));
  assert(await Effect.runPromise(Effect.isFailure(f.store.removeHandle(id, "beta"))));
  assert.equal((await change()).status, 200);
  assert.deepEqual(released, ["hosted/vault", "hosted/vault"]);
  assert.deepEqual(await Effect.runPromise(f.store.handles()), []);
  assert.equal((await f.call(path + "/messages", f.alpha, { text: "again" })).status, 409);
});

test("SDK thread events and a safe API error cross the runner boundary, storage and SSE", async t => {
  const { options, start, events, call } = await setup(t);
  const secret = randomUUID();
  const sdk = ClaudeSdkHarnessLayer(({ options }) => ({
    async *[Symbol.asyncIterator]() {
      const key = options.env!.ANTHROPIC_API_KEY;
      yield { type: "assistant", message: { content: [{ type: "text", text: "Main reply" },
        { type: "tool_use", id: "child", name: "Agent", input: { description: "Read " + key, subagent_type: "reader" } }] } };
      yield { type: "assistant", parent_tool_use_id: "child", message: { id: "side", model: "claude-opus-5-5",
        usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Child reply" }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "child" }] } };
      yield { type: "assistant", is_api_error_message: true, api_error_status: 401, message: {
        model: "<synthetic>", content: [{ type: "text", text: "API Error: 401 Invalid key " + key + " " + secret }] } };
      throw new Error("Internal exception " + key);
    },
    close() {},
  }));
  const runner = createContainerServer(secret, { codex: options.adapters.codex!, "claude-sdk": sdk, agy: sdk }, false, true);
  t.after(() => runner.close());
  runner.server.listen(0, "127.0.0.1");
  await once(runner.server, "listening");
  const address = runner.server.address();
  assert(address && typeof address !== "string");
  options.adapters["claude-sdk"] = HttpContainerHarnessLayer("claude-sdk",
    runnerTransport(secret, { dev: "http://127.0.0.1:" + address.port }));
  const path = await start({ ...managed, harness: "claude-sdk" });
  const stream = await events(path);
  const run = await (await call(path)).json();
  const message = "API Error: 401 Invalid key [redacted] [redacted]";
  assert.equal(run.status, "failed");
  assert.equal(run.errorMessage, message);
  assert.equal(run.finalText, "Main reply");
  assert.equal(run.usage.costUsdNanos, 24000);
  assert.deepEqual(stream.flatMap(e => e.type === "error" ? [e.message] : []), [message]);
  assert(stream.some(e => e.type === "text" && e.parentCallId === "child" && e.text === "Child reply"));
  assert(stream.some(e => e.type === "subagent.started" && e.description === "Read [redacted]" && e.subagentType === "reader"));
  assert(stream.some(e => e.type === "subagent.completed" && e.usage?.costUsdNanos === 24000 && e.durationMs != null));
  for (const value of [secret, options.platform!.anthropicApiKey!, "Internal exception"]) {
    assert(!JSON.stringify([run, stream]).includes(value));
  }
});

test("agy exposes its model catalog to the Inspector and assembles only main-thread answers", async t => {
  const { call, start, events, admin, options } = await setup(t);
  const key = randomUUID();
  options.platform!.geminiApiKey = key;
  options.adapters.agy = Layer.succeed(Harness, { kind: "agy", run: (ctx, emit) => Effect.sync(() => {
    assert.equal(ctx.apiKey, key);
    const { runId } = ctx.config;
    for (const [seq, text] of ["first ", "child", key].entries()) {
      emit({ runId, type: "text", seq: seq + 1, ts: "", text, parentCallId: seq === 1 ? "agent" : undefined });
    }
    return { runId, outcome: "completed" as const, durationMs: 42, usage };
  }) });
  const catalog = await (await call("/v1/admin/runs", admin)).json();
  assert.equal(catalog.models.agy.length, 11);
  const path = await start({ ...spec, harness: "agy", model: catalog.models.agy[0] });
  assert(!JSON.stringify(await events(path)).includes(key));
  const result = await (await call(path)).json();
  assert.equal(result.finalText, "first [redacted]");
  assert.equal(result.usage.costUsdNanos, usage.costUsdNanos);
});

test("oversized frames and accumulated UTF-8 traces end on a complete marker and reset each turn", async t => {
  const { call, start, events, alpha } = await setup(t, false, ctx => Effect.sync(() => {
    ctx.trace?.({ first: true });
    if (ctx.config.prompt === "hello") {
      ctx.trace?.({ text: "å".repeat(132000) });
    } else {
      for (let i = 0; i < 20; i++) ctx.trace?.({ text: "å".repeat(120000) });
    }
    ctx.trace?.({ last: true });
    return { runId: ctx.config.runId, durationMs: 1, outcome: "completed" as const, usage: emptyUsage() };
  }));
  const path = await start();
  const read = async () => gunzipSync(await (await call(path + "/trace")).arrayBuffer()).toString();
  const marker = '{"truncated":true}\n';
  await events(path);
  const first = await read();
  assert.equal(first, '{"first":true}\n' + marker);
  assert.equal((await call(path + "/messages", alpha, { text: "again" })).status, 202);
  await events(path);
  const second = (await read()).slice(first.length);
  assert(Buffer.byteLength(second) <= 2 * 1024 * 1024 && second.endsWith(marker));
  assert.equal(second.trim().split("\n").map(line => JSON.parse(line)).length, 10);
  assert.equal((await (await call(path)).json()).status, "completed");
});

test("turn limits cover simultaneous starts and follow-ups, with capacity restored on cancel", async t => {
  const { call, start, events, alpha, beta } = await setup(t, false, execute, { project: 1, turns: 2, streams: 2 });
  const done = await start();
  await events(done);
  const submit = () => call("/v1/runs", alpha, { ...spec, prompt: "wait" });
  const responses = await Promise.all([submit(), submit()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [202, 429]);
  const path = "/v1/runs/" + (await responses.find(r => r.ok)!.json()).runId;
  const follow = () => call(done + "/messages", alpha, { text: "again" });
  assert.equal((await follow()).status, 429);
  await start({ ...spec, prompt: "wait" }, beta);
  assert.equal((await call(path + "/cancel", alpha, {})).status, 202);
  await events(path);
  assert.equal((await follow()).status, 202);
});

test("global admission spans project gates and releases failed reservations", async t => {
  const { call, store, alpha, beta } = await setup(t, false, execute, { project: 2, turns: 1, streams: 2 });
  const create = store.create.bind(store);
  store.create = () => Effect.fail(new StorageError());
  assert.equal((await call("/v1/runs", alpha, spec)).status, 500);
  store.create = create;
  const responses = await Promise.all([alpha, beta].map(key => call("/v1/runs", key, { ...spec, prompt: "wait" })));
  assert.deepEqual(responses.map(r => r.status).sort(), [202, 429]);
  assert.equal((await Effect.runPromise(store.list({}))).length, 1);
});

test("SSE capacity covers admin streams and returns on disconnect and EOF", async t => {
  const { call, start, events, alpha, admin } = await setup(t, false, execute, { project: 1, turns: 2, streams: 1 });
  const path = await start({ ...spec, prompt: "wait" });
  const stream = await call(path + "/events");
  assert.equal(stream.status, 200);
  assert.equal((await call(path.replace("/v1/", "/v1/admin/") + "/events", admin)).status, 429);
  await stream.body!.cancel();
  await call(path + "/cancel", alpha, {});
  await events(path);
  await events(path);
});

const google = { ...spec, harness: "google-managed", model: "gemini-4-hydrogen" };
test("Google rejects unsafe tools and provider resource injection before admission", async t => {
  const { options, call, beta, store } = await setup(t);
  options.platform!.geminiApiKey = randomUUID();
  const server = { name: "test", url: "https://example.test/mcp", bearerToken: randomUUID() };
  for (const mcpServers of [[], [{ ...server, name: "invalid.name" }], [{ ...server, name: "Name" }], [{ ...server, transport: "sse" }],
    [{ ...server, headers: { "X-Test": "synthetic" } }]]) {
    assert.equal((await call("/v1/runs", beta, { ...google, mcpServers })).status, 422);
  }
  for (const input of [{ agent: "other" }, { mcpServers: [{ ...server, credential: "other" }] },
    { previous_interaction_id: "other" }, { environment: "other" }, { model: "gemini-4-neon-low" }]) {
    assert.equal((await call("/v1/runs", beta, { ...google, ...input })).status, 400);
  }
  assert.deepEqual(await Effect.runPromise(store.list({})), []);
});

test("Google follow-ups reuse the environment, charge per turn and recover all IDs after cleanup failure", async t => {
  const f = await setup(t);
  f.options.platform!.geminiApiKey = randomUUID();
  const calls: string[] = [];
  let turn = 0, fail = true;
  f.options.googleManaged = GoogleManagedHarnessAdapter.layer({ apiKey: randomUUID(), fetch: async (target, init) => {
    const req = new Request(target, init);
    const path = req.url.split("v1beta/")[1]!;
    calls.push(path);
    if (path !== "interactions") return new Response(null, { status: fail && path === "interactions/i1" ? 503 : 204 });
    const body = await req.json();
    assert.equal(body.input, turn ? "next" : "hello");
    assert.equal(body.previous_interaction_id, turn ? "i1" : undefined);
    assert.equal(body.environment.environment_id, turn ? "sandbox" : undefined);
    assert(body.system_instruction && body.stream && body.store && body.background);
    assert.deepEqual(body.tools, [{ type: "code_execution" }]);
    assert.equal(body.agent_config.model, google.model);
    assert.equal(body.agent_config.max_total_tokens, turn ? 110 : 113);
    const interaction = { id: "i" + ++turn, environment_id: "sandbox" };
    const usage = { total_input_tokens: 5, total_output_tokens: 1, total_thought_tokens: 1 };
    const frames = [{ event_type: "interaction.created", interaction },
      { event_type: "interaction.completed", interaction: { ...interaction, status: "completed", usage } }];
    return new Response(frames.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""));
  } });
  const path = await f.start({ ...google, model: undefined,
    budget: { maxUsd: 0.00085, softWarnUsd: 0.00004, timeoutMs: 2000 } });
  await f.events(path);
  assert.equal((await f.call(path + "/messages", f.alpha, { text: "next" })).status, 202);
  const events = await f.events(path);
  assert.equal(events.filter(e => e.type === "budget.warning").length, 1);
  const run = await (await f.call(path)).json();
  assert.equal(run.usage.costUsdNanos, 45000);
  assert.equal(run.externalSessionId, "i2");
  assert.equal(run.externalEnvironmentId, "sandbox");
  assert(!JSON.stringify(run).includes("credentialIds"));
  const rotate = () => fetch(f.base + "/v1/projects/alpha", {
    method: "PATCH", headers: { authorization: "Bearer " + f.admin, "content-type": "application/json" },
    body: JSON.stringify({ providerKeys: { geminiApiKey: randomUUID() } }),
  });
  assert.equal((await rotate()).status, 409);
  assert.equal((await f.call(path + "/messages", f.alpha, { text: "again" })).status, 409);
  assert.deepEqual((await Effect.runPromise(f.store.handles()))[0]?.google?.interactionIds, ["i1", "i2"]);
  fail = false;
  await Effect.runPromise(recover(f.options).pipe(Effect.provideService(ControlPlaneStore, f.store)));
  assert.deepEqual(calls.slice(-4), ["interactions/i2/cancel", "environments/sandbox", "interactions/i2", "interactions/i1"]);
  assert.deepEqual(await Effect.runPromise(f.store.handles()), []);
  assert.equal((await rotate()).status, 200);
});

test("platform Google managed accounts are isolated from shell-enabled CLI keys", async t => {
  const f = await setup(t);
  const cli = randomUUID(), hosted = randomUUID();
  f.options.adapters.agy = Layer.succeed(Harness, { kind: "agy", run: execute });
  f.options.platform!.geminiApiKey = cli;
  const seen: string[] = [];
  f.options.googleManaged = Layer.succeed(Harness, { kind: "google-managed", run(ctx, emit) {
    seen.push(ctx.apiKey!);
    return execute(ctx, emit);
  } });
  for (const value of [undefined, cli]) {
    f.options.platform!.googleManagedApiKey = value;
    assert.equal((await f.call("/v1/runs", f.alpha, google)).status, 422);
  }
  f.options.platform!.googleManagedApiKey = hosted;
  await f.events(await f.start(google));
  assert.deepEqual(seen, [hosted]);
});

const openai = { ...spec, harness: "openai-managed" };
test("OpenAI admission isolates CLI keys and rejects unsafe shell, MCP and injected state", async t => {
  const f = await setup(t);
  const cli = f.options.platform!.codexApiKey!;
  for (const key of [undefined, cli, cli + " "]) {
    f.options.platform!.openaiManagedApiKey = key;
    assert.equal((await f.call("/v1/runs", f.beta, openai)).status, 422);
  }
  assert.equal((await f.call("/v1/runs", f.alpha, spec)).status, 422);
  f.options.platform!.openaiManagedApiKey = randomUUID();
  assert.equal((await f.call("/v1/runs", f.alpha, openai)).status, 422);
  const server = { name: "test", url: "https://example.test/mcp", bearerToken: randomUUID() };
  for (const extra of [{ transport: "sse" }, { headers: { "X-Test": "synthetic" } }]) {
    assert.equal((await f.call("/v1/runs", f.beta, { ...openai, mcpServers: [{ ...server, ...extra }] })).status, 422);
  }
  assert.equal((await f.call("/v1/runs", f.beta, { ...openai, session: "sess_other" })).status, 400);
  assert.deepEqual(await Effect.runPromise(f.store.list({})), []);
});

test("OpenAI BYOK rejects a bad key without trapping rotation, resumes and recovers failed cleanup", async t => {
  const f = await setup(t);
  const bad = randomUUID(), good = randomUUID();
  const rotate = (openaiApiKey: string) => fetch(f.base + "/v1/projects/beta", {
    method: "PATCH", headers: { authorization: "Bearer " + f.admin, "content-type": "application/json" },
    body: JSON.stringify({ providerKeys: { openaiApiKey } }),
  });
  const calls: string[] = [];
  let denied = true, fail = true;
  const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 1 } };
  const turn = { session_id: "sess_1", id: "turn_1", status: "completed", subagent_id: null, usage };
  const stream = (...frames: object[]) => new Response(frames.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""));
  f.options.openaiManaged = OpenAIManagedHarnessAdapter.layer({ apiKey: good, fetch: async (target, init) => {
    const req = new Request(target, init);
    const path = req.url.split("/sessions")[1]!;
    calls.push(req.method + " " + path);
    if (denied) return new Response(null, { status: 401 });
    if (path === "") return stream({ type: "agent.session.created", session: { id: "sess_1" }, event_id: "e1" },
      { type: "agent.session.turn.completed", turn, event_id: "e2" });
    if (req.method === "DELETE") return new Response(null, { status: fail ? 503 : 204 });
    if (req.method === "POST") {
      const body = await req.json();
      if (body.events?.[0]?.input) assert.equal(body.events[0].input[0].content[0].text, "next");
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/events")) return stream();
    if (path.includes("/items?")) return Response.json({ data: [], has_more: false, last_id: null });
    return Response.json({ data: [{ ...turn, id: "turn_2" }, turn] });
  } });
  assert.equal((await rotate(bad)).status, 200);
  await f.events(await f.start(openai, f.beta), 0, f.beta);
  assert.deepEqual(await Effect.runPromise(f.store.handles()), []);
  assert.equal((await rotate(good)).status, 200);
  denied = false;
  const path = await f.start(openai, f.beta);
  await f.events(path, 0, f.beta);
  assert.equal((await f.call(path + "/messages", f.beta, { text: "next" })).status, 202);
  await f.events(path, 0, f.beta);
  const run = await (await f.call(path, f.beta)).json();
  assert.equal(run.usage.costUsdNanos, 2000000);
  assert.equal(run.externalSessionId, "sess_1");
  assert.equal((await f.call(path, f.alpha)).status, 404);
  assert.equal((await rotate(randomUUID())).status, 409);
  assert.equal((await Effect.runPromise(f.store.handles()))[0]?.openai?.turnId, "turn_2");
  fail = false;
  await Effect.runPromise(recover(f.options).pipe(Effect.provideService(ControlPlaneStore, f.store)));
  assert.deepEqual(calls.slice(-2), ["POST /sess_1/events", "DELETE /sess_1"]);
  assert.deepEqual(await Effect.runPromise(f.store.handles()), []);
});
