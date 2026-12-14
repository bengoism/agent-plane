import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CodexHarnessAdapter } from "../src/runner/codex-adapter.ts";
import type { NormalizedRunEvent, RunConfig } from "../src/contracts/index.ts";
import { batch } from "./fixture.ts";

const complete = `console.log(JSON.stringify({type:"turn.completed",usage:{
  input_tokens:100,cached_input_tokens:10,output_tokens:1}}));`;
const hang = 'setInterval(() => {}, 1000);';
const prefix = `#!/usr/bin/env node
import {readFileSync, readdirSync, statSync} from "node:fs";
const args = process.argv.join(" ");
const config = readFileSync(process.env.CODEX_HOME + "/config.toml","utf8");
const meter = config.match(/endpoint="([^"]+)"/)[1];
const proxy = config.match(/url="([^"]+)"/)[1];
const message = text => console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"a",text}}));
const prompt = readFileSync(0,"utf8");
`;

async function fixture(t: TestContext, source: string) {
  const dir = await mkdtemp(join(tmpdir(), "fake-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const exe = join(dir, "codex.mjs");
  await writeFile(exe, prefix + source, { mode: 0o700 });
  const config = {
    runId: "test", harness: "codex", model: "gpt-6.3-astra", prompt: "only stdin",
    containerProfile: "minimal",
    mcpServers: [{ name: "test", url: "http://127.0.0.1:1", bearerToken: String(randomUUID()), headers: undefined as Record<string, string> | undefined }],
    budget: { maxUsd: 1, softWarnUsd: 0.8, timeoutMs: 5000 },
  } satisfies RunConfig;
  const events: NormalizedRunEvent[] = [];
  const controller = new AbortController();
  const run = (observe?: (e: NormalizedRunEvent) => void) =>
    Effect.runPromise(new CodexHarnessAdapter(exe).run({ config, signal: controller.signal }, e => {
      events.push(e);
      observe?.(e);
    }));
  return { run, events, controller, config, exe };
}

test("no parent secrets in child env/argv/home, unique proxy per server and cleanup", async t => {
  const { config, events, run } = await fixture(t, `
    if (prompt !== 'only stdin' || args.includes(prompt) || process.env.PARENT_SECRET ||
        process.cwd() !== process.env.CODEX_HOME || readdirSync('.').sort().join() !== 'auth.json,config.toml' ||
        args.includes('127.0.0.1') || (statSync('config.toml').mode & 0o777) !== 0o600 ||
        (statSync('.').mode & 0o777) !== 0o700) process.exit(1);
    const ports = [...config.matchAll(/127[.]0[.]0[.]1:([0-9]+)/g)].map(m=>m[1]);
    message(JSON.stringify({args,env:process.env,home:process.cwd(),ports,config}));
    ${complete}`);
  const first = config.mcpServers[0]!;
  config.mcpServers.push({ ...first, name: "two", bearerToken: randomUUID() });
  process.env.PARENT_SECRET = first.bearerToken;
  t.after(() => { delete process.env.PARENT_SECRET; });
  const summary = await run();
  assert.equal(summary.outcome, "completed");
  assert.equal(summary.usage.costUsdNanos, 764000);
  const event = events.find(e => e.type === "text");
  assert(event?.type === "text");
  const { home, args, env, ports, config: settings } = JSON.parse(event.text);
  assert.match(args, /--sandbox read-only --disable shell_tool/);
  assert.match(args, /model_reasoning_effort="low"/);
  assert(!JSON.stringify({args,env}).includes("[redacted]"));
  assert.equal(settings.match(/\[redacted\]/g).length, 3); // local URLs only
  assert(!settings.includes("127.0.0.1"));
  assert(!existsSync(home));
  assert.equal(new Set(ports).size, 3);
  for (const port of ports) await assert.rejects(fetch("http://127.0.0.1:" + port));
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3, 4]);
  assert.equal(events.at(-1)?.type, "run.completed");
});

test("BYOK reaches Codex only via its own environment, without a shared login file", async t => {
  const { config, exe } = await fixture(t, `
    const key = process.env.CODEX_API_KEY;
    if (!key || config.includes(key) || args.includes(key) || readdirSync('.').includes('auth.json')) process.exit(1);
    message("received");
    ${complete}`);
  const apiKey = randomUUID();
  const events: NormalizedRunEvent[] = [];
  const summary = await Effect.runPromise(new CodexHarnessAdapter(exe).run({ config, apiKey }, e => events.push(e)));
  assert.equal(summary.outcome, "completed");
  assert(!JSON.stringify(events).includes(apiKey));
});

test("redacts secrets, Bearer and base64 in text and errors", async t => {
  const { config, events, run } = await fixture(t, `
    message("private-value header-value Bearer other " + "A".repeat(900));
    console.log(JSON.stringify({type:"turn.failed",error:{message:"private-value"}}));`);
  config.mcpServers[0]!.bearerToken = "private-value";
  config.mcpServers[0]!.headers = { "X-Tenant": "header-value" };
  assert.equal((await run()).outcome, "failed");
  assert(!/private-value|header-value|other|AAAA/.test(JSON.stringify(events)));
  assert(events.some(e => e.type === "error"));
});

test("OTLP warning once, JSONL reconciliation and budget stop even if CLI ignores TERM", async t => {
  const { config, events, run } = await fixture(t, `
    process.on('SIGTERM', () => message('TERM'));
    await fetch(meter, {method:'POST', body: ${JSON.stringify(batch(50))}});
    ${complete}
    ${hang}`);
  config.budget = { maxUsd: 0.000764, softWarnUsd: 0.0004, timeoutMs: 5000 };
  const summary = await run();
  assert.equal(summary.outcome, "budget.exceeded");
  assert.equal(summary.usage.costUsdNanos, 764000);
  assert.equal(events.filter(e => e.type === "budget.warning").length, 1);
  assert.equal(events.filter(e => e.type === "budget.exceeded").length, 1);
  assert(events.some(e => e.type === "text" && e.text === "TERM"));
});

test("OTLP stops an in-flight turn before JSONL, independently of timeout", async t => {
  const { events, run } = await fixture(t, `
    await fetch(meter, { method: 'POST', body: ${JSON.stringify(batch(125000))} });
    ${hang}`);
  assert.equal((await run()).outcome, "budget.exceeded");
  assert.equal(events.at(-1)?.type, "run.completed");
});

test("abort kills a descendant that ignores TERM and disconnects stdio", async t => {
  const { run, controller } = await fixture(t, `
    import {spawn} from "node:child_process";
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.send('ready');${hang}"],
      {stdio:['ignore','ignore','ignore','ipc']});
    child.once("message", () => message(String(child.pid)));
    ${hang}`);
  let pid = 0;
  const summary = await run(e => {
    if (e.type === "text") {
      pid = Number(e.text);
      controller.abort();
    }
  });
  assert.equal(summary.outcome, "cancelled");
  assert(pid > 0);
  for (let i = 0; i < 50 && existsSync("/proc/" + pid); i++) await delay(20);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("timeout, pre-abort, missing executable, invalid JSONL and absent usage", async t => {
  const slow = await fixture(t, hang);
  slow.config.budget.timeoutMs = 100;
  assert.equal((await slow.run()).outcome, "timeout");
  slow.controller.abort();
  assert.equal((await slow.run()).outcome, "cancelled");
  const missing = await Effect.runPromise(new CodexHarnessAdapter("/nonexistent/codex").run(
    { config: slow.config, signal: new AbortController().signal }, () => {}));
  assert.equal(missing.outcome, "failed");
  for (const script of ["console.log('invalid')", "message('no usage')"]) {
    assert.equal((await (await fixture(t, script)).run()).outcome, "failed");
  }
});

test("exact USD equality closes proxy before the TERM grace period", async t => {
  const { run, events, config } = await fixture(t, `
    process.on('SIGTERM', async () => {
      try {
        await fetch(proxy);
        message("still open");
      } catch {
        message("closed");
      }
      process.exit(0);
    });
    console.log(JSON.stringify({type:"turn.completed",usage:{
      input_tokens:123,cached_input_tokens:0,output_tokens:0}}));
    ${hang}`);
  config.budget = { maxUsd: 0.000984, softWarnUsd: 0.000984, timeoutMs: 3000 };
  assert.equal((await run()).outcome, "budget.exceeded");
  assert(events.some(e => e.type === "budget.warning"));
  assert(events.some(e => e.type === "text" && e.text === "closed"));
});

test("cancellation still counts a final telemetry flush during TERM", async t => {
  const { run, controller } = await fixture(t, `
    process.on("SIGTERM", async () => {
      await fetch(meter, { method: "POST", body: ${JSON.stringify(batch(200))} });
      process.exit(0);
    });
    message("ready");
    ${hang}`);
  const summary = await run(e => { if (e.type === "text") controller.abort(); });
  assert.equal(summary.outcome, "cancelled");
  assert.equal(summary.usage.costUsdNanos, 1600000);
});

test("full masked Codex text survives beyond the preview limit", async t => {
  const { run, events } = await fixture(t, `message("word ".repeat(1200) + "alpha_run_synthetic end");${complete}`);
  assert.equal((await run()).outcome, "completed");
  const event = events.find(e => e.type === "text");
  assert(event?.type === "text" && event.text.length > 6000);
  assert.match(event.text, /\[redacted\] end$/);
});

test("Fiber.interrupt awaits process exit, closes both listeners and removes CODEX_HOME", async t => {
  const { config, exe } = await fixture(t, `
    process.on("SIGTERM", () => process.exit(0));
    message(JSON.stringify({ pid: process.pid, home: process.cwd(),
      ports: [new URL(meter).port, new URL(proxy).port] }));
    ${hang}`);
  let ready: { pid: number; home: string; ports: string[] } | undefined;
  const fiber = Effect.runFork(new CodexHarnessAdapter(exe).run({ config }, event => {
    if (event.type === "text") ready = JSON.parse(event.text);
  }));
  try { await t.waitFor(() => assert(ready)); }
  finally { await Effect.runPromise(Fiber.interrupt(fiber)); }
  assert(ready);
  assert(!existsSync(ready.home));
  const { pid } = ready;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  for (const port of ready.ports) await assert.rejects(fetch("http://127.0.0.1:" + port));
});

test("the first stop wins when a deadline expires during budget cleanup", { timeout: 5000 }, async t => {
  const { config, exe } = await fixture(t, `
    process.on("SIGTERM", () => message("terminating"));
    ${complete}
    ${hang}`);
  config.budget = { maxUsd: 0.000764, softWarnUsd: 0.0004, timeoutMs: 200 };
  const summary = await Effect.runPromise(Effect.gen(function*() {
    const term = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(new CodexHarnessAdapter(exe).run({ config }, event => {
      if (event.type === "text" && event.text === "terminating") Deferred.doneUnsafe(term, Effect.void);
    }));
    yield* Deferred.await(term);
    yield* TestClock.adjust(600);
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.equal(summary.outcome, "budget.exceeded");
});

for (const sandbox of ["workspace-write", "danger-full-access"] as const) {
  test("Codex isolates shell output from private configuration and removes both directories in " + sandbox, async t => {
    const { config, exe, events } = await fixture(t, `
      import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
      const home = process.env.CODEX_HOME, cwd = process.cwd();
      if (home !== process.env.HOME || home === cwd || readdirSync('.').length || process.env.RUNNER_SECRET ||
          (statSync(home).mode & 0o777) !== 0o700 || (statSync(cwd).mode & 0o777) !== 0o700) process.exit(1);
      mkdirSync("deps");
      writeFileSync("deps/result", "ok");
      symlinkSync(new URL(".", import.meta.url), "deps/link");
      chmodSync("deps", 0o555);
      message(JSON.stringify({args, home, cwd, config}));
      ${complete}`);
    const previous = process.env.RUNNER_SECRET;
    process.env.RUNNER_SECRET = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env.RUNNER_SECRET;
      else process.env.RUNNER_SECRET = previous;
    });
    const summary = await Effect.runPromise(new CodexHarnessAdapter(exe, sandbox).run({
      config: { ...config, allowShell: true }, apiKey: randomUUID(),
    }, e => events.push(e)));
    assert.equal(summary.outcome, "completed");
    const event = events.find(e => e.type === "text");
    assert(event?.type === "text");
    const { args, home, cwd } = JSON.parse(event.text);
    for (const flag of ["--sandbox " + sandbox, 'model_reasoning_effort="medium"', 'approval_policy="never"',
      "--strict-config", "--ephemeral", "--skip-git-repo-check", "--disable multi_agent", "--disable plugins", "--disable apps"]) {
      assert(args.includes(flag));
    }
    assert(!args.includes("shell_tool"));
    assert(!event.text.includes("127.0.0.1") && !event.text.includes(config.mcpServers[0]!.bearerToken));
    assert(!existsSync(home) && !existsSync(cwd));
  });
}
