import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { Context, Effect, Layer } from "effect";
import { createFetchHandler } from "../src/server/fetch.ts";
import { NodeWebhooks } from "../src/server/webhooks.ts";
import { ClaudeSdkHarnessLayer } from "../src/runner/claude-sdk-adapter.ts";
import { StorageError } from "../src/errors.ts";
import { emptyUsage } from "../src/contracts/usage.ts";
import { hash } from "../src/server/config.ts";
import { ControlPlaneStore, TraceBlobStore, type Run } from "../src/storage/index.ts";
import { encryptionKey, randomSecret } from "../src/storage/crypto.ts";
import { PgStoreLayer, type Transaction } from "../src/storage/pg-store.ts";
import { DiskBlobStoreLayer } from "../src/storage/disk-store.ts";
import { R2BlobStore, R2BlobStoreLayer, type Bucket } from "../src/storage/r2-store.ts";

export async function database() {
  const db = new PGlite();
  for (const name of ["0001_init", "0002_runtime", "0003_self_serve_projects"]) {
    await db.exec(await readFile(new URL("../migrations/" + name + ".sql", import.meta.url), "utf8"));
  }
  await db.exec(`CREATE ROLE backend NOINHERIT;
    GRANT agent_plane_admin, agent_plane_tenant TO backend;`);
  for (const slug of ["a", "b"]) {
    await db.query("INSERT INTO projects(id,slug,name,api_key_hash,default_profile) VALUES ($1,$2,$2,$3,'light-mcp')",
      ["id-" + slug, slug, hash(slug)]);
  }
  await db.exec(`INSERT INTO agent_runs(id, project_id, harness, model, profile, status, max_usd_nanodollars, trace_blob_key, started_at)
    VALUES (gen_random_uuid(),'id-a','codex','model','studio-heavy','completed',1,'legacy',now())`);
  await db.exec(await readFile("migrations/0004_environments.sql", "utf8"));
  assert.deepEqual((await db.query(`SELECT profile, enabled FROM agent_runs JOIN environments ON profile=slug`)).rows,
    [{ profile: "studio-heavy", enabled: false }]);
  await db.exec("DELETE FROM agent_runs WHERE trace_blob_key='legacy'");
  await db.exec(await readFile("migrations/0005_environment_shell.sql", "utf8"));
  await db.exec(await readFile("migrations/0006_agy_harness.sql", "utf8"));
  await db.exec(await readFile("migrations/0007_google_managed_harness.sql", "utf8"));
  await db.exec(await readFile("migrations/0008_openai_managed_harness.sql", "utf8"));
  await db.exec("SET SESSION AUTHORIZATION backend");
  const transact: Transaction = work => Effect.tryPromise({
    try: () => db.transaction(tx => work(async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows)),
    catch: () => new StorageError(),
  });
  return { db, layer: PgStoreLayer(transact) };
}

test("Postgres directory, atomic cursor, usage, eval, cleanup and RLS under a non-owner login", async t => {
  const { db, layer } = await database();
  t.after(() => db.close());
  const ts = new Date().toISOString();
  const id = crypto.randomUUID();
  const run: Run = { id, project: "a", harness: "claude-sdk", model: "claude-sonnet-5-5", profile: "minimal",
    usage: emptyUsage(), evalGroupId: "ab", status: "running", maxUsdNanos: 9000000000, traceBlobKey: id,
    createdAt: ts, startedAt: ts, metadata: { name: "x' OR true --" }, durationMs: 0, lastSeq: 0, toolCalls: 0 };
  await Effect.runPromise(Effect.gen(function*() {
    const store = yield* ControlPlaneStore;
    const directory = yield* store.projects();
    assert.equal(directory[0]?.defaultProfile, "minimal");
    assert.deepEqual(directory[0]?.apiKeyHash, hash("a"));
    yield* store.create(run);
    yield* store.create({ ...run, harness: "codex", id: crypto.randomUUID(), traceBlobKey: "other" });
    yield* store.create({ ...run, project: "b", id: crypto.randomUUID(), traceBlobKey: "b" });
    assert.equal((yield* store.list({ project: "a", evalGroupId: "ab" })).length, 2);
    assert.equal((yield* store.list({ project: "a", harness: "codex", limit: 1 })).length, 1);
    assert.equal((yield* store.list({ evalGroupId: "ab" })).length, 3);
    assert.equal((yield* store.list({ project: "' OR true --" })).length, 0);
    assert.equal(yield* store.get(id, "b"), undefined);
    const oid = crypto.randomUUID();
    yield* store.create({ ...run, id: oid, traceBlobKey: oid, harness: "openai-managed", model: "gpt-6.3-astra" });
    const pending = { runId: oid, session: "", openai: { requestId: crypto.randomUUID() } };
    yield* store.saveHandle(pending, "a");
    assert.deepEqual(yield* store.handles("a"), [pending]);
    assert.deepEqual(yield* store.handles("b"), []);
    yield* store.removeHandle(oid, "a");
    const gid = crypto.randomUUID();
    yield* store.create({ ...run, id: gid, traceBlobKey: gid, harness: "google-managed", model: "gemini-4-hydrogen" });
    const google = { environmentId: "env", credentialIds: ["cred"], interactionIds: ["first", "second"] };
    yield* store.saveHandle({ runId: gid, session: "second", google }, "a");
    assert.equal((yield* store.get(gid, "a"))?.externalEnvironmentId, "env");
    assert.deepEqual(yield* store.handles("b"), []);
    yield* store.removeHandle(gid, "a");
    const handle = { runId: id, session: "s", vault: "v" };
    assert(yield* Effect.isFailure(store.saveHandle(handle, "b")));
    yield* store.saveHandle(handle, "a");
    assert.deepEqual(yield* store.handles(), [handle]);
    yield* store.removeHandle(id, "a");
    assert.deepEqual(yield* store.handles(), []);
    const first = { runId: id, seq: 1, ts, type: "text" as const, text: "hello" };
    run.lastSeq = 1;
    assert(yield* Effect.isFailure(store.append({ ...run, project: "b" }, first)));
    yield* store.append(run, first);
    assert(yield* Effect.isFailure(store.append(run, first)));
    assert(yield* Effect.isFailure(store.append({ ...run, lastSeq: 3 }, { ...first, seq: 3 })));
    run.usage = { ...run.usage, inputTokens: 52, costUsdNanos: 5000000000 };
    run.lastSeq++;
    run.status = "completed";
    run.completedAt = ts;
    run.maxUsdNanos++;
    const last = { type: "run.completed" as const, runId: id, seq: 2, ts, usage: run.usage,
      outcome: "completed" as const, durationMs: 0 };
    yield* store.append(run, last);
    assert.deepEqual(yield* store.events(id, 1, "a"), [last]);
    assert.deepEqual(yield* store.events(id, 0, "b"), []);
    assert.deepEqual(yield* store.events(id, 0), [first, last]);
    assert.deepEqual(JSON.parse(JSON.stringify(yield* store.get(id, "a"))), run);
  }).pipe(Effect.provide(layer)));

  await db.exec("SET ROLE agent_plane_admin; UPDATE environments SET enabled=false WHERE slug='dev'");
  await assert.rejects(db.query("DELETE FROM environments"), /permission denied/);
  // Deliberately omit SQL project predicates. RLS must work independently.
  await db.exec("SET ROLE agent_plane_tenant");
  assert.deepEqual((await db.query("SELECT slug FROM environments ORDER BY slug")).rows,
    [{ slug: "browser-office" }, { slug: "minimal" }]);
  await assert.rejects(db.query("UPDATE environments SET enabled=true"), /permission denied/);
  await assert.rejects(db.query("INSERT INTO environments DEFAULT VALUES"), /permission denied/);
  assert.equal((await db.query("SELECT * FROM projects")).rows.length, 0);
  await db.exec("SET app.project_id = 'id-b'");
  assert.deepEqual((await db.query("SELECT slug FROM projects")).rows, [{ slug: "b" }]);
  await assert.rejects(db.query("UPDATE projects SET name='changed'"), /permission denied/);
  await assert.rejects(db.query("INSERT INTO projects DEFAULT VALUES"), /permission denied/);
  assert.equal((await db.query("SELECT * FROM agent_run_events")).rows.length, 0);
  assert.equal((await db.query("UPDATE agent_runs SET status='failed' WHERE id=$1 RETURNING id", [id])).rows.length, 0);
  await assert.rejects(db.query("INSERT INTO agent_run_events VALUES ($1,3,now(),'text','{}')", [id]), /row-level security/);
  await assert.rejects(db.query("UPDATE agent_runs SET project_id='id-a'"), /row-level security/);
});

test("R2 and disk verify, mask and bound merged gzip members", async t => {
  const files = new Map<string, Uint8Array>();
  let cancelled = 0, reads = 0;
  const bucket: Bucket = {
    async put(k, v) { files.set(k, v); },
    async get(k) {
      const file = files.get(k);
      return file ? { size: file.length, body: { async cancel() { cancelled++; } },
        async arrayBuffer() { reads++; return Uint8Array.from(file).buffer; } } : null;
    },
    async delete(k) { files.delete(k); },
  };
  const key = "a/run/raw.ndjson.gz";
  const dir = await mkdtemp(join(tmpdir(), "disk-traces-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const layer of [R2BlobStoreLayer(bucket), DiskBlobStoreLayer(dir)]) {
    await Effect.runPromise(Effect.gen(function*() {
      const store = yield* TraceBlobStore;
      assert.equal(yield* store.get(key), undefined);
      const part = gzipSync(JSON.stringify({ value: "private", secret: "hidden", text: "Bearer raw" }) + "\n");
      yield* store.put(key, Buffer.concat([part, part]), ["private"]);
      const data = gunzipSync((yield* store.get(key))!).toString();
      assert.doesNotMatch(data, /private|hidden|raw/);
      assert.equal(data.trim().split("\n").length, 2);
      for (const large of [Buffer.alloc(7 * 1024 * 1024), gzipSync(Buffer.alloc(7 * 1024 * 1024))]) {
        yield* store.put(key, large);
        assert.deepEqual(JSON.parse(gunzipSync((yield* store.get(key))!).toString()), { truncated: true });
      }
      const line = JSON.stringify({ text: "å".repeat(120000) }) + "\n";
      yield* store.put(key, Buffer.concat([gzipSync(line.repeat(15)), gzipSync(line.repeat(6))]));
      const merged = gunzipSync((yield* store.get(key))!);
      assert(merged.length <= 4 * 1024 * 1024);
      assert(merged.toString().endsWith('{"truncated":true}\n'));
      const marker = '{"truncated":true}\n';
      yield* store.put(key, gzipSync(marker + '{"truncated":true,"text":"a"}\n'), ["a"]);
      const masked = gunzipSync((yield* store.get(key))!).toString();
      assert(masked.startsWith(marker));
      assert(!masked.includes('"a"'));
      assert(yield* Effect.isFailure(store.put(key, gzipSync("bad"))));
      assert(yield* Effect.isFailure(store.get("../bad")));
    }).pipe(Effect.provide(layer)));
  }
  await Effect.runPromise(Effect.gen(function*() {
    const store = yield* TraceBlobStore;
    const before = reads;
    files.set(key, Buffer.alloc(6 * 1024 * 1024));
    assert.deepEqual(JSON.parse(gunzipSync((yield* store.get(key))!).toString()), { truncated: true });
    assert.equal(cancelled, 1);
    assert.equal(reads, before);
    assert(store instanceof R2BlobStore);
    yield* store.delete(key);
    assert.equal(files.size, 0);
  }).pipe(Effect.provide(R2BlobStoreLayer(bucket))));
});

test("Fetch → SDK → PG/R2 handles auth rotation, multi-turn totals, Last-Event-ID and inspector reads", async t => {
  const { db, layer } = await database();
  t.after(() => db.close());
  const context = await Effect.runPromise(Effect.scoped(Layer.build(layer)));
  const prompts: string[] = [];
  const adapter = ClaudeSdkHarnessLayer(({ prompt }) => ({
    async *[Symbol.asyncIterator]() {
      prompts.push(prompt);
      yield { type: "result", subtype: "success", result: "answer", usage: { input_tokens: 10, output_tokens: 2 } };
    },
    close() {},
  }));
  const files = new Map<string, Uint8Array>();
  const r2 = R2BlobStoreLayer({
    async put(key, value) { files.set(key, value); },
    async get(key) {
      const file = files.get(key);
      return file ? { size: file.length, body: { async cancel() {} }, arrayBuffer: async () => Uint8Array.from(file).buffer } : null;
    },
    async delete(key) { files.delete(key); },
  });
  const app = await createFetchHandler({ encryptionKey: await Effect.runPromise(encryptionKey(randomSecret().toString("hex"))),
    platform: { anthropicApiKey: crypto.randomUUID() }, adapters: { "claude-sdk": adapter }, adminToken: "inspector" },
    Layer.merge(Layer.succeedContext(context), r2), NodeWebhooks, async file => file);
  t.after(() => Effect.runPromise(app.dispose));
  const call = (path: string, key: string, body?: unknown, after = 0) => app.fetch(new Request("https://test" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + key, "content-type": "application/json", "last-event-id": String(after) },
    body: JSON.stringify(body),
  }));
  const challenge = await call("/ui", "a");
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers.get("www-authenticate"), 'Basic realm="Inspector"');
  assert.equal(challenge.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
  const http = await app.fetch(new Request("http://test/ui", { headers: { "x-forwarded-proto": "https" } }));
  assert.equal(http.headers.has("strict-transport-security"), false);
  assert.equal(await (await call("/ui", "inspector")).text(), "index.html");
  assert.equal((await call("/v1/runs", "a")).status, 200);
  await db.exec("SET SESSION AUTHORIZATION postgres; UPDATE projects SET api_key_hash=sha256('rotated'::bytea) WHERE slug='a'; SET SESSION AUTHORIZATION backend");
  assert.equal((await call("/v1/runs", "a")).status, 401);
  const input = { harness: "claude-sdk", model: "claude-sonnet-5-5", prompt: "first", evalGroupId: "pair",
    budget: { maxUsd: 1, softWarnUsd: 0.00006, timeoutMs: 2000 } };
  for (const patch of [{ profile: "dev" }, { webhookUrl: "https://untrusted.test" }]) {
    assert.equal((await call("/v1/runs", "rotated", { ...input, ...patch })).status, 400);
  }
  const created = await call("/v1/runs", "rotated", input);
  assert.equal(created.status, 202);
  const path = "/v1/runs/" + (await created.json()).runId;
  await app.idle();
  const first = await (await call(path, "rotated")).json();
  assert.equal(first.status, "completed");
  assert.equal((await call(path + "/events", "b")).status, 404);
  assert.equal((await call(path + "/messages", "rotated", { text: "second" })).status, 202);
  await app.idle();
  const second = await (await call(path, "rotated")).json();
  assert.equal(second.usage.costUsdNanos, 80000);
  assert.match(prompts[1]!, /first[\s\S]*answer[\s\S]*second/);
  const tail = await (await call(path + "/events", "rotated", undefined, first.lastSeq)).text();
  assert(tail.startsWith("id: " + (first.lastSeq + 1) + "\n"));
  assert.match(tail, /budget.warning/);
  assert.match(tail, /run.completed/);
  const trace = gunzipSync(await (await call(path + "/trace", "rotated")).arrayBuffer()).toString();
  assert.equal(trace.trim().split("\n").length, 2);
  assert.equal(files.size, 1);
  assert.equal((await (await call("/v1/admin/evals/pair", "inspector")).json()).runs.length, 1);
});
