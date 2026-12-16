import { gzipSync } from "node:zlib";
import { decodeTrace } from "../src/ui/trace.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, dur, money, pct, tok } from "../src/ui/format.js";
import { threadDetails } from "../src/ui/inspector.js";
import { build } from "../src/ui/model.js";

const usage = costUsdNanos => ({ costUsdNanos, inputTokens: 200, cachedInputTokens: 190, cacheWriteInputTokens: 6, outputTokens: 40 });
const run = { id: "demo", durationMs: 12000, usage: usage(0), status: "running" };
const start = { type: "run.started", harness: "claude-sdk", model: "model" };
const command = (callId, command) => ({ type: "tool.started", tool: "Bash", callId, payload: JSON.stringify({ command }) });
const done = (callId, ok = true) => ({ type: "tool.completed", tool: "Bash", callId, ok, payload: '"output"' });
const agent = (callId, phase = "started") => ({ type: "subagent." + phase, callId, tool: "Agent" });
const frames = (...events) => [start, ...events].map((event, i) => ({
  ...event, runId: run.id, seq: i + 1, ts: new Date(i * 500).toISOString(),
}));

test("formats milliseconds, nanos and cache percentages without rollover or division by zero", () => {
  assert.deepEqual([dur(42), dur(3600), dur(59999), dur(850000), clock(850000)], ["42ms", "3.6s", "1m 00s", "14m 10s", "14:10"]);
  assert.deepEqual([money(1), money(0), money(4821340000)], ["<$0.01", "$0.00", "$4.82"]);
  assert.deepEqual([tok(23500), tok(2300000), pct(1, 3), pct(0, 0)], ["24k", "2.30M", "33%", "—"]);
});

test("pairs interleaved calls and assigns cumulative deltas to the preceding step", () => {
  const events = frames(command("a", "echo a"), command("b", "echo b"), { ...done("b"), durationMs: 22 },
    { type: "usage", usage: usage(500) }, done("a", false), { type: "usage", usage: usage(750) });
  const model = build(run, events);
  assert.deepEqual(model.steps.map(s => [s.title, s.duration, s.cost, s.output]), [
    ["echo a", 2000, 250, "output"], ["echo b", 22, 500, "output"],
  ]);
  assert.equal(model.cache, "95%");
  assert.equal(model.rows.length, 2);
  assert.deepEqual(model.tools.get("Bash"), { count: 2, duration: 2022, failed: 1 });
  assert.equal(model.failures[0].callId, "a");
  assert.deepEqual(build(run, events), model);
});

test("correlates named proxy responses by server, tool and time, including late closes", () => {
  const proxy = { type: "status", state: "mcp", server: "docs", method: "POST", tool: "find", httpStatus: 503, durationMs: 980 };
  const events = frames({ type: "tool.started", tool: "mcp__docs__find", callId: "a" },
    { ...proxy, server: "other" }, proxy, { ...done("a", false), tool: "mcp__docs__find" },
    { type: "tool.started", tool: "find", server: "docs", callId: "b" }, { ...done("b"), tool: "find" },
    { ...proxy, tool: "list" }, { ...proxy, httpStatus: 200 });
  const { steps } = build(run, events);
  assert.equal(steps[0].title, "docs · find");
  assert.equal(steps[0].mcp.httpStatus, 503);
  assert.equal(steps[0].mcp.durationMs, 980);
  assert.equal(steps[1].mcp.httpStatus, 200);
});

test("groups a long sequence mechanically and breaks on words and family changes", () => {
  const events = frames(...Array.from({ length: 100 }, (_, i) =>
    [command(String(i), "echo " + i), done(String(i), i !== 4)]).flat(),
    { type: "thought", text: "Check files" }, command("a", "pwd"), done("a"),
    ...["Read", "Grep", "Glob"].map(tool => ({ type: "tool.started", tool, callId: tool })));
  const { rows, count } = build(run, events);
  assert.equal(count, 104);
  assert.deepEqual(rows.map(s => s.title), ["100 commands", "Check files", "pwd", "3 reads"]);
  assert.equal(rows[0].failed, 1);
  assert.equal(rows[0].note, "echo 0, echo 1, echo 2, +97");
  assert.equal(rows[3].running, true);
});

test("coalesces legacy agent wrappers and bounds inferred children to their time window", () => {
  const events = frames({ type: "tool.started", tool: "Agent", callId: "a", payload: '{"description":"Review files"}' },
    agent("a"), command("1", "ls"), done("1"),
    { ...done("a"), tool: "Agent", payload: '[{"type":"text","text":"Done"}]' },
    agent("a", "completed"), command("4", "whoami"));
  const { rows, count, threads } = build(run, events);
  assert.equal(count, 2);
  assert.deepEqual(rows.map(s => s.title), ["Review files", "whoami"]);
  assert.equal(threads[0].note, "Done");
  assert.equal(threads[0].cost, undefined);
  assert.deepEqual(threads[0].children.map(c => c.title), ["ls"]);
  assert.deepEqual(threadDetails(threads[0]), ["Review files", "2s"]);
});

test("parallel Waterfall rows keep exact children, thread usage and main replies across turns", () => {
  const events = frames(agent("a"), command("old", "ls"), agent("a", "completed"),
    { type: "run.completed", durationMs: 2000, usage: usage(0) }, start,
    { type: "tool.started", tool: "Agent", callId: "a" },
    { ...agent("a"), description: "Review files", subagentType: "reader" },
    { type: "tool.started", tool: "Task", callId: "b" }, agent("b"),
    { ...command("2", "pwd"), parentCallId: "a" }, done("2"),
    { ...agent("nested"), parentCallId: "a" },
    { type: "thought", text: "Check", parentCallId: "nested" },
    { type: "text", text: "Main" }, { type: "text", text: "Side", parentCallId: "b" },
    { ...agent("nested", "completed"), parentCallId: "a", ok: false },
    { ...agent("a", "completed"), usage: usage(123000000), durationMs: 4650 },
    { ...agent("b", "completed"), usage: usage(0), durationMs: 4800 },
    { type: "text", text: "Unmatched", parentCallId: "missing" });
  const { rows, threads: [old, a, b, nested], result, failures } = build(run, events);
  assert.deepEqual(old.children.map(s => s.title), ["ls"]);
  assert.deepEqual(rows.filter(s => s.agent), [old, a, b]);
  assert(a.start < b.start && a.start + a.duration > b.start);
  assert.deepEqual(a.children.map(s => s.title), ["pwd", "Agent"]);
  assert.deepEqual(b.children.map(s => s.title), ["Side"]);
  assert.equal(nested.children[0].title, "Check");
  assert.deepEqual(failures, [nested]);
  assert.equal(a.cost, 123000000);
  assert.deepEqual(threadDetails(a), ["Review files · reader", "4.7s · $0.12 · 200 in · 40 out"]);
  assert.deepEqual(threadDetails(b), ["Task", "4.8s · $0.00 · 200 in · 40 out"]);
  assert.equal(result, "Main");
});

test("Run Detail uses the masked provider message during replay and after persistence", () => {
  const message = "API Error: 400 You have reached your specified API usage limits [redacted]";
  const events = frames(agent("a"), { type: "error", message });
  assert.equal(build(run, events).error, message);
  assert.equal(build({ ...run, status: "failed", errorMessage: message }, []).error, message);
});

test("keeps live snapshots current across historical completions and reused IDs", () => {
  const events = frames(command("a", "pwd"), done("a"),
    { type: "run.completed", durationMs: 1100, outcome: "completed", usage: usage(50) },
    start, command("a", "ls"));
  const model = build({ ...run, lastSeq: 6, usage: usage(70) }, events);
  assert.equal(model.usage.costUsdNanos, 70);
  assert.deepEqual(model.steps.map(s => [s.title, s.start, s.running]), [["pwd", 500, false], ["ls", 1600, true]]);
});

test("handles empty, interrupted and failed runs, truncated payloads and artifacts", () => {
  assert.deepEqual(build(run, []).rows, []);
  const events = frames({ ...command("a"), payload: '{"truncated"' }, { type: "artifact", path: "out/report.txt" },
    { type: "text", text: "Partial" }, { type: "error", message: "Failed to write" });
  const model = build({ ...run, status: "failed" }, events);
  assert.equal(model.steps[0].running, false);
  assert.equal(model.steps[0].input, '{"truncated"');
  assert.equal(model.error, "Failed to write");
  assert.equal(model.result, "Partial");
  assert.deepEqual(model.files, ["out/report.txt"]);
});

test("reads every gzip member of a resumed run and rejects a truncated last turn", async () => {
  const signal = new AbortController().signal;
  const file = new Blob([gzipSync('{"type":"first"}\n'), gzipSync('{"type":"second"}\n')]);
  assert.deepEqual(await decodeTrace(file, signal), [{ type: "first" }, { type: "second" }]);
  await assert.rejects(decodeTrace(file.slice(0, -2), signal));
});

test("uses a safe label for empty tool names and honors the agent frame's explicit parent", () => {
  const events = frames(agent("a"), agent("b"),
    { type: "tool.started", tool: "", callId: "blank", parentCallId: "b" },
    { type: "tool.started", tool: "Agent", callId: "c" }, { ...agent("c"), parentCallId: "a" });
  const { rows, threads } = build(run, events);
  assert.equal(threads[1].children[0].title, "Tool");
  assert.equal(threads[2].parent, rows[0].id);
});

test("a background launch does not end the subagent Waterfall bar", () => {
  const launch = [{ ...agent("a"), description: "Review" }, { ...done("a"), durationMs: 20 }];
  assert(build(run, frames(...launch)).threads[0].running);
  const { threads } = build(run, frames(...launch, { type: "text", text: "Done", parentCallId: "a" },
    { ...agent("a", "completed"), durationMs: 1500, ok: true }));
  assert.equal(threads[0].note, "Done");
  assert.equal(threads[0].duration, 1500);
  assert.equal(threads[0].end, 2000);
});

test("Antigravity command previews use the CLI command and retain denied status", () => {
  const events = frames({ type: "tool.started", tool: "run_command", callId: "c", payload: '{"CommandLine":"echo OK"}' },
    { type: "tool.completed", tool: "run_command", callId: "c", ok: false, durationMs: 14 });
  const { steps } = build({ ...run, harness: "agy" }, events);
  assert.equal(steps[0].kind, "bash");
  assert.equal(steps[0].title, "echo OK");
  assert.equal(steps[0].failed, true);
});
