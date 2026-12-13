import { Effect } from "effect";
import { runHarness } from "../src/runner/harness.ts";
import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import jpeg from "jpeg-js";
import type { NormalizedRunEvent } from "../src/contracts/index.ts";
import { CodexHarnessAdapter } from "../src/runner/codex-adapter.ts";

function page() {
  const palette = [
    ["RED", 0xff0000ff], ["GREEN", 0x00c000ff], ["BLUE", 0x0000ffff],
    ["YELLOW", 0xffff00ff], ["BLACK", 0x000000ff], ["WHITE", 0xffffffff],
  ] as const;
  const colors = [...palette];
  for (let i = colors.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [colors[i], colors[j]] = [colors[j]!, colors[i]!];
  }
  const width = 600, height = 240;
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.writeUInt32BE(colors[Math.floor(i % width / 100)]![1], i * 4);
  const bytes = jpeg.encode({ data, width, height }, 84).data;
  const metadata = {
    target: "page", pageNumber: 1, pageText: "", attemptNumber: 1, renderKind: "initial",
    model: "synthetic", refIds: [], planPage: null, jpegBytes: bytes.length,
  };
  return {
    expected: colors.map(([name]) => name).join(" "),
    // Synthetic vision response. No answer in the metadata.
    content: [
      { type: "text", text: JSON.stringify(metadata, null, 2) },
      { type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" },
    ],
  };
}

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

async function smoke(vision: boolean) {
  const tool = vision ? "inspect_page" : "get_brand_rules";
  const runId = vision ? "vision-demo" : "brand-demo";
  const rule = randomBytes(6).toString("hex");
  const { expected, content } = vision ? page() : {
    expected: rule, content: [{ type: "text", text: JSON.stringify({ brand_code: rule }) }],
  };
  const token = ["test", "run", "secret", "token"].join("_");
  let calls = 0, rejected = 0;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) {
      rejected++;
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return void res.writeHead(202).end();
      let result;
      switch (method) {
        case "initialize":
          result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: runId, version: "1" } };
          break;
        case "tools/list":
          result = { tools: [{
            name: tool, description: vision ? "Inspect a rendered page as JPEG" : "Read brand rules",
            inputSchema: { type: "object", properties: vision ? { pageNumber: { type: "integer" } } : {} },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          }] };
          break;
        case "tools/call":
          assert.equal(params.name, tool);
          if (vision) assert.equal(params.arguments.pageNumber, 1);
          calls++;
          result = { content };
          break;
        default:
          result = {};
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port + "/mcp";
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const events: NormalizedRunEvent[] = [];
    const summary = await Effect.runPromise(runHarness({
      signal: controller.signal,
      config: {
        runId, model: "gpt-6.3-astra", harness: "codex",
        containerProfile: vision ? "light-mcp" : "studio-heavy",
        mcpServers: [{ name: runId, url, bearerToken: token }],
        budget: { maxUsd: 0.5, softWarnUsd: 0.4, timeoutMs: 45_000 },
        prompt: vision
          ? "Call vision-demo inspect_page once with pageNumber 1. Reply ONLY with the six equal vertical stripe colors from left to right, uppercase English words separated by spaces. If no image reply NO_IMAGE."
          : "Call brand-demo get_brand_rules once. Reply ONLY with the exact brand_code.",
      },
    }, event => events.push(event)).pipe(Effect.provide(CodexHarnessAdapter.layer())));
    const last = events.findLast(e => e.type === "text");
    const answer = last?.type === "text" ? last.text.trim() : "";
    assert(!JSON.stringify(events).includes(token));
    console.log(JSON.stringify({ ...summary, calls, rejected, expected, answer,
      usd: summary.usage.costUsdNanos / 1e9, events: events.map(e => e.type === "error" ? e.message : e.type) }));
    assert.equal(summary.outcome, "completed");
    assert.equal(rejected, 1);
    assert.equal(calls, 1);
    assert(events.some(e => e.type === "tool.started" && e.tool === tool));
    assert(events.some(e => e.type === "tool.completed" && e.tool === tool && e.ok));
    assert(events.some(e => e.type === "usage" && e.usage.costUsdNanos > 0));
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.equal(answer, expected);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

for (const vision of [false, true]) {
  if (controller.signal.aborted) break;
  try {
    await smoke(vision);
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : "Smoke failed");
    process.exitCode = 1;
  }
}
