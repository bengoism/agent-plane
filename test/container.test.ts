import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { request } from "node:http";
import assert from "node:assert/strict";
import { Effect, Fiber, Layer } from "effect";
import { emptyUsage } from "../src/contracts/usage.ts";
import type { NormalizedRunEvent, RunConfig } from "../src/contracts/index.ts";
import { workerWebhooks } from "../src/worker/destination.ts";
import { WebhookDispatcher } from "../src/server/dispatcher.ts";
import { createContainerServer, relay } from "../src/runner/container-server.ts";
import { selfHostConfig } from "../src/server/self-host.ts";
import { Harness, runHarness, type HarnessAdapter } from "../src/runner/harness.ts";
import { CloudflareContainerHarnessLayer, egress, permits, runResponse, webhookStart, type ContainerBinding } from "../src/worker/container-harness.ts";

const secret = crypto.randomUUID();
const environment = { allowShell: true, imageRef: "dev", egressMode: "restricted", resourceTier: "standard-2", allowedHosts: [] } as const;
const config: RunConfig = { runId: "demo", model: "gpt-6.3-astra", harness: "codex",
  containerProfile: "dev", mcpServers: [], budget: { maxUsd: 1, softWarnUsd: 0.8, timeoutMs: 5000 }, prompt: "go" };

async function setup(t: TestContext, run: HarnessAdapter["run"], shell = false) {
  const app = createContainerServer(secret, {
    agy: Layer.succeed(Harness, { kind: "agy", run }),
    codex: Layer.succeed(Harness, { kind: "codex", run }),
    "claude-sdk": Layer.succeed(Harness, { kind: "claude-sdk", run }),
  }, false, shell);
  t.after(() => app.close());
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const addr = app.server.address();
  assert(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const paths: string[] = [];
  const binding = (name: string): ContainerBinding => ({
    getByName: () => ({ fetch(req) {
      const path = new URL(req.url).pathname;
      const policy = req.headers.get("x-runner-policy");
      paths.push((policy ? JSON.parse(policy).imageRef : name) + path);
      return fetch(new Request(url + path, req));
    } }),
  });
  const env = { RUNNER_SECRET: secret, RUNNER: binding("runner") };
  return { env, url, paths, server: app.server };
}

test("run responses stream each frame on demand and keep late traces through EOF", async () => {
  const frames = ['{"type":"run.completed"}\n', '{"trace":{"id":1}}\n'];
  let pulls = 0, destroyed = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      const frame = frames[pulls++];
      if (frame) controller.enqueue(new TextEncoder().encode(frame));
      else controller.close();
    },
  }, { highWaterMark: 0 });
  const response = runResponse(new Response(source, {
    status: 201, headers: { "content-type": "application/x-ndjson" },
  }), () => { destroyed++; });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("content-type"), "application/x-ndjson");
  const reader = response.body!.getReader();
  for (const [index, frame] of frames.entries()) {
    assert.equal(new TextDecoder().decode((await reader.read()).value), frame);
    assert.equal(pulls, index + 1);
    assert.equal(destroyed, 0);
  }
  assert((await reader.read()).done);
  assert.equal(destroyed, 1);
});

test("run responses propagate cancellation before the first read and clean up once", async () => {
  let reason: unknown, destroyed = 0;
  const source = new ReadableStream<Uint8Array>({ cancel(value) { reason = value; } });
  const response = runResponse(new Response(source), () => { destroyed++; });
  await response.body!.cancel("stop");
  assert.equal(reason, "stop");
  assert.equal(destroyed, 1);
});

test("internal runner authenticates both POST routes and cancels a partially received launch", async t => {
  let launched = false;
  const { url } = await setup(t, () => { launched = true; return Effect.never; });
  assert.equal((await fetch(url + "/healthz")).status, 200);
  const runs = url + "/internal/runs";
  const cancel = runs + "/demo/cancel";
  for (const path of [runs, cancel]) {
    assert.equal((await fetch(path, { method: "POST", headers: { authorization: "Bearer nope" } })).status, 401);
  }
  const headers = { authorization: "Bearer " + secret };
  assert.equal((await fetch(runs, { method: "POST", headers, body: "{}" })).status, 400);
  assert.equal((await fetch(runs, { method: "POST", headers, body: JSON.stringify({ ...config, allowShell: true }) })).status, 403);
  const partial = request(runs, { method: "POST", headers: { ...headers, expect: "100-continue" } });
  const received = once(partial, "continue");
  partial.flushHeaders();
  await received;
  assert.equal((await fetch(cancel, { method: "POST", headers })).status, 204);
  const done = once(partial, "response");
  partial.end(JSON.stringify(config));
  const [response] = await done;
  assert.equal(response.statusCode, 409);
  response.resume();
  assert.equal(launched, false);
});

test("a Docker cancel can arrive before launch without blocking the next turn", async t => {
  let launched = 0;
  const { url } = await setup(t, () => Effect.sync(() => {
    launched++;
    return { runId: config.runId, durationMs: 1, outcome: "completed" as const, usage: emptyUsage() };
  }));
  const runs = url + "/internal/runs";
  const headers = { authorization: "Bearer " + secret, "x-runner-turn": crypto.randomUUID() };
  const launch = () => fetch(runs, { method: "POST", headers, body: JSON.stringify(config) });
  assert.equal((await fetch(runs + "/demo/cancel", { method: "POST", headers })).status, 204);
  assert.equal((await launch()).status, 409);
  assert.equal(launched, 0);
  headers["x-runner-turn"] = crypto.randomUUID();
  await (await launch()).text();
  assert.equal(launched, 1);
});

test("Worker selects all three profiles and consumes normalized NDJSON plus masked trace frames", async t => {
  const apiKey = crypto.randomUUID();
  const { env, paths } = await setup(t, (ctx, emit) => Effect.sync(() => {
    assert(ctx.apiKey === apiKey);
    assert.equal(ctx.config.allowShell, ctx.config.containerProfile === "minimal" ? undefined : true);
    assert(!JSON.stringify(ctx.config).includes(apiKey));
    const { runId } = ctx.config;
    const summary = { runId, durationMs: 10, outcome: "completed" as const, usage: emptyUsage() };
    ctx.trace?.({ foo: secret, nested: apiKey });
    emit({ runId, type: "text", text: "åäö", ts: "", seq: 1 });
    emit({ ...summary, type: "run.completed", ts: "", seq: 2 });
    return summary;
  }), true);
  for (const containerProfile of ["dev", "minimal", "browser-office"]) {
    const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
    const harness = containerProfile === "dev" ? "codex" : containerProfile === "minimal" ? "agy" : "claude-sdk";
    const body: RunConfig = { ...config, harness, model: harness === "codex" ? config.model
      : harness === "agy" ? "gemini-4-neon-low" : "claude-sonnet-5-5",
      containerProfile, allowShell: containerProfile !== "minimal" };
    const summary = await Effect.runPromise(runHarness({ config: body, environment: { ...environment, imageRef: body.containerProfile, allowShell: !!body.allowShell }, apiKey, trace: v => trace.push(v) }, e => events.push(e))
      .pipe(Effect.provide(CloudflareContainerHarnessLayer(harness, env))));
    assert.equal(summary.outcome, "completed");
    assert.equal(events[0]?.type === "text" && events[0].text, "åäö");
    assert.deepEqual(trace, [{ foo: "[redacted]", nested: "[redacted]" }]);
  }
  assert.deepEqual(paths, ["dev/internal/runs", "minimal/internal/runs", "browser-office/internal/runs"]);
});

test("interrupt sends cancel, awaits the container finalizer and drains late TERM usage", async t => {
  const started = Promise.withResolvers<void>();
  let released = false;
  const { env, paths } = await setup(t, (ctx, emit) => Effect.gen(function*() {
    yield* Effect.addFinalizer(() => Effect.sleep(30).pipe(Effect.map(() => {
      released = true;
      emit({ runId: ctx.config.runId, type: "usage", seq: 1, ts: "",
        usage: { ...emptyUsage(), inputTokens: 200, costUsdNanos: 1600000 } });
    })));
    started.resolve();
    return yield* Effect.never;
  }));
  const events: NormalizedRunEvent[] = [];
  const fiber = Effect.runFork(runHarness({ config, environment }, e => events.push(e))
    .pipe(Effect.provide(CloudflareContainerHarnessLayer("codex", env))));
  await started.promise;
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.deepEqual(paths, ["dev/internal/runs", "dev/internal/runs/demo/cancel"]);
  assert(released);
  assert.equal(events[0]?.type === "usage" && events[0].usage.costUsdNanos, 1600000);
});

test("truncated NDJSON and wrong run IDs fail closed", async () => {
  for (const text of ['{"type":"text"', '{"type":"text","runId":"other","seq":1,"ts":"","text":"x"}\n', ""]) {
    const binding = { getByName: () => ({ fetch: async () => new Response(text) }) };
    const layer = CloudflareContainerHarnessLayer("codex", { RUNNER: binding, RUNNER_SECRET: secret });
    const received: unknown[] = [];
    assert(await Effect.runPromise(Effect.isFailure(runHarness({ config, environment }, e => received.push(e)).pipe(Effect.provide(layer)))));
    assert.equal(received.length, 0);
  }
});

test("restricted HTTPS pins origins per turn, unrestricted still denies HTTP and private host literals", () => {
  const turn = { ...config, mcpServers: [{ name: "tools", url: "https://tools.example.org/mcp", bearerToken: "test" }] };
  const narrow = egress(turn, { ...environment, allowedHosts: ["docs.example.org"] });
  assert.deepEqual(narrow.hosts, ["api.openai.com", "tools.example.org", "docs.example.org"]);
  const open = egress(turn, { ...environment, egressMode: "unrestricted" });
  assert.deepEqual(open.hosts, ["*"]);
  for (const host of narrow.hosts) assert(permits(new URL("https://" + host), narrow));
  for (const name of ["api.anthropic.com", "other.example.org", "docs.example.org.evil.test"]) {
    assert(!permits(new URL("https://" + name), narrow));
    assert(permits(new URL("https://" + name), open));
  }
  for (const url of ["https://127.1", "http://docs.example.org", "https://docs.example.org:8000", "https://user@docs.example.org"]) {
    for (const mode of [narrow, open]) assert(!permits(new URL(url), mode));
  }
  const absolute = new URL("https://tools.example.org./mcp");
  const approved = egress({ ...config, mcpServers: [{ name: "tools", url: absolute.href, bearerToken: "test" }] }, environment);
  assert(permits(absolute, approved));
  assert(!permits(absolute, narrow));
  assert.deepEqual(egress({ ...config, harness: "agy" }, environment).hosts, ["generativelanguage.googleapis.com"]);
  assert.deepEqual(egress({ ...config, harness: "claude-sdk" }, environment).hosts, ["api.anthropic.com"]);
  assert.deepEqual(webhookStart("minimal", secret), { image: "minimal", enableInternet: true,
    instance: "standard-1", env: { RUNNER_SECRET: secret, WEBHOOK_ONLY: "1" } });
});

test("webhook relay gets only signed bytes and connects to the same validated IP on retries", async () => {
  const webhook = crypto.randomUUID();
  const target = { url: new URL("https://hooks.example.com/notify"), host: "hooks.example.com", address: "8.8.8.8" };
  const received: string[] = [];
  const binding: ContainerBinding = {
    getByName: name => ({ async fetch(req) {
      assert.equal(name, "webhook-delivery");
      assert.equal(req.headers.get("authorization"), "Bearer " + secret);
      const data = await req.json();
      assert(!JSON.stringify(data).includes(webhook));
      assert(await Effect.runPromise(Effect.isFailure(relay({ ...data, address: "127.0.0.1" }))));
      await Effect.runPromise(relay(data, (dest, headers, body) => Effect.sync(() => {
        assert.deepEqual(dest, target);
        assert.equal(JSON.parse(body).runId, "sample");
        received.push(headers["webhook-id"]!);
      })));
      return new Response(null, { status: received.length === 1 ? 502 : 204 });
    } }),
  };
  await Effect.runPromise(WebhookDispatcher.use(dispatcher => dispatcher.deliver(target, webhook,
    { type: "run.completed", status: "completed", runId: "sample", costUsdNanos: 0 })).pipe(
    Effect.provide(workerWebhooks({ RUNNER: binding, RUNNER_SECRET: secret }))));
  assert.equal(received.length, 2);
  assert.equal(received[0], received[1]);
});

test("shared HTTP runner masks BYOK traces and scopes cancellation to a single turn", async t => {
  const apiKey = crypto.randomUUID();
  const started = Promise.withResolvers<void>();
  let released = 0;
  const { url, server } = await setup(t, (ctx, emit) => Effect.gen(function*() {
    assert.equal(ctx.apiKey, apiKey);
    assert(!JSON.stringify(ctx.config).includes(apiKey));
    yield* Effect.addFinalizer(() => Effect.sync(() => { released++; }));
    if (ctx.config.prompt === "wait") {
      started.resolve();
      return yield* Effect.never;
    }
    ctx.trace?.({ value: apiKey, other: secret });
    const summary = { runId: ctx.config.runId, durationMs: 1, outcome: "completed" as const, usage: emptyUsage() };
    emit({ ...summary, type: "run.completed", ts: "", seq: 1 });
    return summary;
  }));
  const requests: { turn: string; key?: string }[] = [];
  server.on("request", req => requests.push({
    turn: String(req.headers["x-runner-turn"]), key: req.headers["x-provider-api-key"]?.toString(),
  }));
  const trace: unknown[] = [];
  const { options } = await Effect.runPromise(selfHostConfig({
    ADMIN_TOKEN: crypto.randomUUID(), RUNNER_SECRET: secret, ENCRYPTION_KEY: "ab".repeat(32),
    DATABASE_URL: "postgres://plane_backend:" + crypto.randomUUID() + "@postgres/plane",
    RUNNER_ENVIRONMENTS: "minimal=http://runner-minimal:8080,custom-py=" + url,
  }));
  const layer = options.adapters.codex;
  const run = (prompt: string) => runHarness({ config: { ...config, containerProfile: "custom-py", prompt }, apiKey, trace: v => trace.push(v) },
    () => {}).pipe(Effect.provide(layer));
  assert.equal((await Effect.runPromise(run("first"))).outcome, "completed");
  assert.deepEqual(trace, [{ value: "[redacted]", other: "[redacted]" }]);
  assert.equal(released, 1);
  const fiber = Effect.runFork(run("wait"));
  await started.promise;
  const [first, next] = requests;
  assert(first && next && first.turn !== next.turn && next.key === apiKey);
  const late = await fetch(url + "/internal/runs/demo/cancel", { method: "POST",
    headers: { authorization: "Bearer " + secret, "x-runner-turn": first.turn } });
  assert.equal(late.status, 204);
  assert.equal(released, 1);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(released, 2);
  assert.deepEqual(requests.at(-1), { turn: next.turn, key: undefined });
  assert.equal((await Effect.runPromise(run("third"))).outcome, "completed");
  assert.equal(released, 3);
});
