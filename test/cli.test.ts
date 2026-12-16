import { Effect } from "effect";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode, RunContract } from "../src/contracts/index.ts";

const spec = {
  runId: "cli", harness: "codex", model: "gpt-6.3-astra", prompt: "ping", containerProfile: "minimal",
  budget: { maxUsd: 1, softWarnUsd: 0.8, timeoutMs: 5000 }, mcpServers: [],
};

test("CLI consumes stdin and creates a private, exclusive NDJSON file plus a JSON summary", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "runner-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "auth.json"), JSON.stringify({ OPENAI_API_KEY: crypto.randomUUID() }), { mode: 0o600 });
  await writeFile(join(cwd, "codex"), `#!/bin/sh
cat >/dev/null
echo '{"type":"turn.completed","usage":{"input_tokens":8,"cached_input_tokens":1,"output_tokens":5}}'
`, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../src/runner/cli.ts", import.meta.url));
  const run = () => spawnSync(process.execPath, [cli], {
    cwd, env: { PATH: cwd + ":/usr/bin:/bin", CODEX_HOME: cwd }, encoding: "utf8", input: JSON.stringify(spec),
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const output = join(cwd, "events.ndjson");
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  const contents = await readFile(output, "utf8");
  const events = contents.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(e => e.type), ["run.started", "usage", "run.completed"]);
  assert.deepEqual(events.at(-1).usage, JSON.parse(result.stdout).usage);
  assert.equal(run().status, 1);
  assert.equal(await readFile(output, "utf8"), contents);
});

test("rejects malformed or insecure specs before launch", () => {
  const valid = (value: unknown) => Effect.runSync(Effect.isSuccess(decode(RunContract, value)));
  const server = { name: "x", url: "https://example.org", bearerToken: "test" };
  for (const change of [
    { url: "bad" }, { url: "http://example.org" }, { url: "https://name:password@example.org" },
    { name: "x.url" }, { bearerToken: "x\r\n" }, { headers: { "X-Tenant": "a\nb" } },
  ]) {
    assert(!valid({ ...spec, mcpServers: [{ ...server, ...change }] }));
  }
  assert(!valid({ ...spec, mcpServers: [server, server] }));
  assert(!valid({ ...spec, budget: { ...spec.budget, maxUsd: 0 } }));
});
