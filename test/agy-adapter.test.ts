import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { NormalizedRunEvent, RunConfig } from "../src/contracts/index.ts";
import { AgyHarnessAdapter } from "../src/runner/agy-adapter.ts";
import { runHarness } from "../src/runner/harness.ts";

const prefix = `#!/usr/bin/env node
import {existsSync, readFileSync, readdirSync, statSync} from "node:fs";
import assert from "node:assert/strict";
const {HOME: home, GEMINI_API_KEY: key} = process.env;
const dir = home + "/.gemini/antigravity-cli";
const read = path => {
  assert.equal(statSync(path).mode & 0o777, 0o600);
  return JSON.parse(readFileSync(path, "utf8"));
};
const settings = read(dir + "/settings.json");
const message = JSON.parse(readFileSync(0, "utf8")).message;
const log = event => console.log(JSON.stringify(event));
const usage = {input_tokens:1000, output_tokens:10, thinking_tokens:8, cache_read_tokens:500};
const step = (step_index, text_delta) => log({event:"step_update", step_update:{
  conversation_id:"main",step_index,state:"DONE",step_type:"agent_response",text_delta,usage}});
const finish = response => log({event:"result",result:{status:"SUCCESS",usage,response}});
`;
const hang = 'setInterval(() => {}, 1000);';

async function fixture(t: TestContext, source: string) {
  const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "agy.mjs");
  await writeFile(cli, prefix + source, { mode: 0o700 });
  const config: { -readonly [K in keyof RunConfig]: RunConfig[K] } = { runId: "test", harness: "agy", model: "gemini-4-hydrogen-low", prompt: "hello",
    containerProfile: "minimal", mcpServers: [], budget: { maxUsd: 1, softWarnUsd: 0.001, timeoutMs: 5000 } };
  const events: NormalizedRunEvent[] = [], trace: unknown[] = [];
  const controller = new AbortController();
  const apiKey = crypto.randomUUID();
  const run = (options: { localLogin?: boolean; useEnv?: boolean; observe?: (e: NormalizedRunEvent) => void } = {}) =>
    Effect.runPromise(runHarness({ config, signal: controller.signal, apiKey: options.useEnv ? undefined : apiKey,
      trace: record => trace.push(record) }, event => {
      events.push(event);
      options.observe?.(event);
    }).pipe(Effect.provide(AgyHarnessAdapter.layer(cli, options.localLogin))));
  return { dir, events, trace, config, apiKey, controller, run };
}

function environment(t: TestContext, name: string, value?: string) {
  const previous = process.env[name];
  const set = (v?: string) => { if (v === undefined) delete process.env[name]; else process.env[name] = v; };
  t.after(() => set(previous));
  set(value);
}

test("agy isolates the turn, denies shell, closes stdin and injects MCP credentials only upstream", async t => {
  const bearer = crypto.randomUUID(), header = crypto.randomUUID(), other = crypto.randomUUID();
  for (const k of ["GEMINI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "RUNNER_SECRET", "GOOGLE_GEMINI_BASE_URL"]) {
    environment(t, k, other);
  }
  let authorized = false;
  const server = createServer((req, res) => {
    authorized = req.headers.authorization === "Bearer " + bearer && req.headers["x-demo"] === header;
    res.end(bearer + " " + header);
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const { config, apiKey, run, events, trace } = await fixture(t, `
    import { execFileSync } from "node:child_process";
    assert.equal(process.cwd(),home);
    assert(settings.permissions.deny.includes("download_url(*)"));
    const cwd = home + "/.gemini/config";
    const [group] = read(cwd + "/hooks.json").restricted.PreToolUse;
    assert.equal(group.matcher, "*");
    const decide = input => JSON.parse(execFileSync("sh", ["-c", group.hooks[0].command], { cwd, input })).decision;
    const tool = (name, args) => decide(JSON.stringify({toolCall:{name,args}}));
    for (const name of ["run_command","read_file","write_file","edit_file","run_workflow","search_web","schedule",
      "invoke_subagent","define_subagent","manage_subagents","swarm","generate_image","read_url_content",
      "browser_open","open_browser_url","download_url","unknown","mcp_other_ping",null]) assert.equal(tool(name),"deny");
    assert.equal(decide("{"),"deny");
    assert.equal(tool("call_mcp_tool",{ServerName:"other",ToolName:"ping"}),"deny");
    assert.equal(tool("mcp_demo_ping"),"allow");
    assert.equal(tool("call_mcp_tool",{ServerName:"demo",ToolName:"ping"}),"allow");
    assert.equal(tool("finish"),"allow");
    assert.equal(settings.modelProvider, "gemini");
    assert(settings.permissions.deny.includes("command(*)") && settings.permissions.deny.includes("read_file(*)"));
    assert.deepEqual(readdirSync(dir).sort(),["mcp","settings.json"]);
    assert.equal(statSync(dir + "/mcp").mode & 0o777, 0o500);
    assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE,"true");
    assert.equal(message.content, "hello");
    assert.equal(process.argv.slice(2).join(" "), "--output-format stream-json --dangerously-skip-permissions --disable-slash-commands --model gemini-4-hydrogen-low --input-format stream-json");
    const mcp = read(home + "/.gemini/config/mcp_config.json");
    const {serverUrl} = mcp.mcpServers.demo;
    assert.deepEqual(mcp,{mcpServers:{demo:{serverUrl}}});
    const data = JSON.stringify([process.env,process.argv,settings,mcp]);
    for (const v of ${JSON.stringify([bearer, header, other])}) assert(!data.includes(v));
    assert(!JSON.stringify([process.argv,settings,mcp]).includes(key));
    assert(!JSON.stringify(process.env).includes(serverUrl));
    const reply = await (await fetch(serverUrl)).text();
    const text = JSON.stringify({home,port:new URL(serverUrl).port,serverUrl,reply,key});
    step(1,text); finish(text);`);
  config.mcpServers = [{ name: "demo", url: "http://127.0.0.1:" + addr.port, bearerToken: bearer, headers: { "x-demo": header } }];
  const summary = await run();
  assert.equal(summary.outcome, "completed");
  assert(authorized);
  assert.equal(summary.usage.costUsdNanos, 1612500);
  for (const v of [apiKey, bearer, header, other, "/mcp/"]) assert(!JSON.stringify([events, trace]).includes(v));
  const e = events.find(e => e.type === "text");
  assert(e?.type === "text");
  const { home, port, key } = JSON.parse(e.text);
  assert.equal(key, "[redacted]");
  assert(!existsSync(home));
  await assert.rejects(fetch("http://127.0.0.1:" + port));
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.equal(events.at(-1)?.type, "run.completed");
});

test("agy uses the environment key in a separate shell workspace", async t => {
  const { config, apiKey, run, events } = await fixture(t, `
    assert.notEqual(process.cwd(), home);
    assert(!settings.permissions);
    assert(!existsSync(home + "/.gemini/config/hooks.json"));
    assert.equal(settings.modelProvider, "gemini");
    finish(key);`);
  environment(t, "GEMINI_API_KEY", apiKey);
  config.allowShell = true;
  assert.equal((await run({ useEnv: true })).outcome, "completed");
  assert(events.some(e => e.type === "text" && e.text === "[redacted]"));
});

test("only standalone runs may copy the CLI login without personal settings or MCP", async t => {
  const { dir, apiKey, run, events } = await fixture(t, `
    assert(!key && !settings.modelProvider);
    assert(!existsSync(home+"/.gemini/config/mcp_config.json"));
    assert.deepEqual(readdirSync(dir).sort(),["antigravity-oauth-token","settings.json"]);
    finish(read(dir+"/antigravity-oauth-token").token.access_token);`);
  environment(t, "HOME", dir);
  environment(t, "GEMINI_API_KEY");
  const cli = join(dir, ".gemini", "antigravity-cli");
  await mkdir(cli, { recursive: true });
  const login = join(cli, "antigravity-oauth-token");
  await writeFile(login, JSON.stringify({ token: { access_token: apiKey } }));
  await writeFile(join(cli, "settings.json"), "private");
  assert.equal((await run({ useEnv: true })).outcome, "completed");
  assert(!JSON.stringify(events).includes(apiKey));
  assert.equal((await run({ useEnv: true, localLogin: false })).outcome, "failed");
  assert((await readFile(login, "utf8")).includes(apiKey));
});

test("agy warns once and interrupts a stalled CLI as soon as the second step exceeds budget", async t => {
  const { run, events, config } = await fixture(t, 'step(1,"one."); step(2,"two.");' + hang);
  config.budget = { ...config.budget, maxUsd: 0.003 };
  assert.equal((await run()).outcome, "budget.exceeded");
  assert.deepEqual(events.map(e => e.type), ["run.started", "text", "usage", "budget.warning", "text", "usage",
    "budget.exceeded", "run.completed"]);
});

test("agy cleans up on cancellation and timeout", async t => {
  const { run, config, events, controller } = await fixture(t, 'step(1,home + "/");' + hang);
  assert.equal((await run({ observe(e) { if (e.type === "text") controller.abort(); } })).outcome, "cancelled");
  const e = events.find(e => e.type === "text");
  assert(e?.type === "text" && !existsSync(e.text));
  const stalled = await fixture(t, hang);
  stalled.config.budget = { ...config.budget, timeoutMs: 200 };
  assert.equal((await stalled.run()).outcome, "timeout");
});

test("agy keeps a bounded masked provider error on nonzero exit", async t => {
  const { run, events, apiKey, trace } = await fixture(t, `
    log({event:"result",result:{status:"ERROR",error:"Error 400: "+key+" "+"word ".repeat(100),usage}});
    process.exitCode = 1;`);
  assert.equal((await run()).outcome, "failed");
  const errors = events.filter(e => e.type === "error");
  assert.equal(errors.length, 1);
  assert(errors[0]?.message.startsWith("Error 400: [redacted]") && errors[0].message.length <= 300);
  assert(!JSON.stringify([events, trace]).includes(apiKey));
});

test("agy requires a successful terminal result and validates the model before launch", async t => {
  const { run, config } = await fixture(t, 'step(1,"partial");');
  assert.equal((await run()).outcome, "failed");
  config.model = "gpt-6.3-astra";
  await assert.rejects(run(), /Invalid request/);
});

test("agy retains measured spend when the CLI cancels or fails with zero final counters", async t => {
  for (const status of ["CANCELED", "INTERRUPTED", "ERROR"]) {
    const { run, events } = await fixture(t, `
      step(1,"partial");
      log({event:"result",result:{status:"${status}",error:"Provider unavailable",
        usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0}}});
      process.exitCode = 1;`);
    const summary = await run();
    assert.equal(summary.outcome, status === "ERROR" ? "failed" : "cancelled");
    assert.equal(summary.usage.costUsdNanos, 1612500);
    assert.deepEqual(events.filter(e => e.type === "error").map(e => e.message),
      status === "ERROR" ? ["Provider unavailable"] : []);
  }
});

test("agy masks secondary Google keys even without an exact secret match", async t => {
  const { run, events, trace } = await fixture(t, 'finish("secondary AIza" + "a_9-b".repeat(7));');
  assert.equal((await run()).outcome, "completed");
  assert(events.some(e => e.type === "text" && e.text === "secondary [redacted]"));
  assert(!JSON.stringify(trace).includes("AIza"));
});

// Exercise the installed CLI with deterministic Gemini responses and loopback MCP.
test("real agy enforces the restricted tool policy", { skip: !process.env.TEST_AGY }, async t => {
  const calls = [
    { name: "schedule", args: { Prompt: "ok", DurationSeconds: 1 } },
    { name: "search_web", args: { query: "example" } },
    { name: "invoke_subagent", args: { TypeName: "self", Role: "test", Prompt: "ok" } },
    { name: "run_command", args: { CommandLine: "echo ok", toolSummary: "test", WaitMsBeforeAsync: 100 } },
    { name: "read_file", args: { Path: "example.txt" } },
    { name: "write_file", args: { Path: "example.txt", Content: "ok" } },
    { name: "edit_file", args: { Path: "example.txt", Target: "ok", Replacement: "test" } },
    { name: "run_workflow", args: { Script: "print(1)" } },
    { name: "mcp_demo_ping", args: { toolSummary: "ping" } },
  ];
  const replies: string[] = [];
  let index = 0, pings = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/mcp") {
      if (req.method !== "POST") return res.writeHead(405).end();
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return res.writeHead(202).end();
      if (method === "tools/call" && params.name === "ping") pings++;
      const result = method === "initialize" ? { protocolVersion: params.protocolVersion,
        serverInfo: { name: "demo", version: "1" }, capabilities: { tools: {} } }
        : method === "tools/list" ? { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "pong" }] };
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
    if (!req.url?.includes(":streamGenerateContent")) return res.writeHead(404).end();
    if (index) replies.push(JSON.stringify(JSON.parse(body).contents.at(-1)));
    const call = calls[index++];
    const response = { candidates: [{ index: 0, finishReason: "STOP",
      content: { role: "model", parts: [call ? { functionCall: call } : { text: "OK" }] } }],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 5, totalTokenCount: 205 } };
    res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + JSON.stringify(response) + "\n\n");
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const { dir, config, run } = await fixture(t, "");
  await writeFile(join(dir, "agy.mjs"), `#!/bin/sh
export GOOGLE_GEMINI_BASE_URL=${origin}
exec agy "$@"
`);
  config.mcpServers = [{ name: "demo", url: origin + "/mcp", bearerToken: "test" }];
  config.model = "gemini-4-carbon-low";
  config.budget = { ...config.budget, timeoutMs: 20000 };
  const result = await run();
  for (const [i, { name }] of calls.slice(0, -1).entries()) {
    assert.match(replies[i] ?? "", /Disabled by runner policy/, name + " " + replies[i]);
  }
  assert.equal(pings, 1);
  assert.equal(result.outcome, "completed");
});
