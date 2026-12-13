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
import { Harness, runHarness, type HarnessAdapter } from "../src/runner/harness.ts";
import { CloudflareContainerHarnessLayer, type ContainerBinding } from "../src/worker/container-harness.ts";

const secret = crypto.randomUUID();
const config: RunConfig = { runId: "demo", model: "gpt-6.3-astra", harness: "codex",
  containerProfile: "studio-heavy", mcpServers: [], budget: { maxUsd: 1, softWarnUsd: 0.8, timeoutMs: 5000 }, prompt: "go" };

async function setup(t: TestContext, run: HarnessAdapter["run"]) {
  const app = createContainerServer(secret, {
    codex: Layer.succeed(Harness, { kind: "codex", run }),
    "claude-sdk": Layer.succeed(Harness, { kind: "claude-sdk", run }),
  });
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
      paths.push(name + path);
      return fetch(new Request(url + path, req));
    } }),
  });
  const env = { RUNNER_SECRET: secret, STUDIO_HEAVY: binding("studio"), LIGHT_MCP: binding("light") };
  return { env, url, paths };
}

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

test("Worker selects both profiles and consumes normalized NDJSON plus masked trace frames", async t => {
  const apiKey = crypto.randomUUID();
  const { env, paths } = await setup(t, (ctx, emit) => Effect.sync(() => {
    assert(ctx.apiKey === apiKey);
    assert(!JSON.stringify(ctx.config).includes(apiKey));
    const { runId } = ctx.config;
    const summary = { runId, durationMs: 10, outcome: "completed" as const, usage: emptyUsage() };
    ctx.trace?.({ foo: secret, nested: apiKey });
    emit({ runId, type: "text", text: "åäö", ts: "", seq: 1 });
    emit({ ...summary, type: "run.completed", ts: "", seq: 2 });
    return summary;
  }));
  for (const harness of ["codex", "claude-sdk"] as const) {
    const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
    const body = harness === "codex" ? config : { ...config, harness, model: "claude-sonnet-5-5", containerProfile: "light-mcp" as const };
    const summary = await Effect.runPromise(runHarness({ config: body, apiKey, trace: v => trace.push(v) }, e => events.push(e))
      .pipe(Effect.provide(CloudflareContainerHarnessLayer(harness, env))));
    assert.equal(summary.outcome, "completed");
    assert.equal(events[0]?.type === "text" && events[0].text, "åäö");
    assert.deepEqual(trace, [{ foo: "[redacted]", nested: "[redacted]" }]);
  }
  assert.deepEqual(paths, ["studio/internal/runs", "light/internal/runs"]);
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
  const fiber = Effect.runFork(runHarness({ config }, e => events.push(e))
    .pipe(Effect.provide(CloudflareContainerHarnessLayer("codex", env))));
  await started.promise;
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.deepEqual(paths, ["studio/internal/runs", "studio/internal/runs/demo/cancel"]);
  assert(released);
  assert.equal(events[0]?.type === "usage" && events[0].usage.costUsdNanos, 1600000);
});

test("truncated NDJSON and wrong run IDs fail closed", async () => {
  for (const text of ['{"type":"text"', '{"type":"text","runId":"other","seq":1,"ts":"","text":"x"}\n', ""]) {
    const binding = { getByName: () => ({ fetch: async () => new Response(text) }) };
    const layer = CloudflareContainerHarnessLayer("codex", { STUDIO_HEAVY: binding, LIGHT_MCP: binding, RUNNER_SECRET: secret });
    const received: unknown[] = [];
    assert(await Effect.runPromise(Effect.isFailure(runHarness({ config }, e => received.push(e)).pipe(Effect.provide(layer)))));
    assert.equal(received.length, 0);
  }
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
    Effect.provide(workerWebhooks({ STUDIO_HEAVY: binding, RUNNER_SECRET: secret }))));
  assert.equal(received.length, 2);
  assert.equal(received[0], received[1]);
});
