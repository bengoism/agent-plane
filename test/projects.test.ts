import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { Effect, Layer } from "effect";
import postgres from "postgres";
import { emptyUsage } from "../src/contracts/usage.ts";
import { StorageError } from "../src/errors.ts";
import { Harness } from "../src/runner/harness.ts";
import { createFetchHandler } from "../src/server/fetch.ts";
import { NodeWebhooks } from "../src/server/webhooks.ts";
import { encryptionKey, open, randomSecret, seal } from "../src/storage/crypto.ts";
import { ControlPlaneStore, TraceBlobStore } from "../src/storage/index.ts";
import { LocalBlobs, LocalStore, LocalStoreLayer } from "../src/storage/local-store.ts";
import { PgStoreLayer, type Transaction } from "../src/storage/pg-store.ts";
import { workerDestination } from "../src/worker/destination.ts";

test("AES-256-GCM checks canonical keys, version, tag, project and field", async () => {
  const raw = randomSecret();
  for (const bad of ["", "a".repeat(63), raw.toString("hex") + "z", raw.toString("base64") + "\n", "z".repeat(64)]) {
    assert(await Effect.runPromise(Effect.isFailure(encryptionKey(bad))));
  }
  await Effect.runPromise(Effect.gen(function*() {
    const key = yield* encryptionKey(raw.toString("hex"));
    const same = yield* encryptionKey(raw.toString("base64"));
    const wrong = yield* encryptionKey(randomSecret().toString("base64"));
    const value = crypto.randomUUID();
    const enc = yield* seal(key, "alpha", "webhook_secret", value);
    assert.equal(enc.length, value.length + 29);
    assert.equal(enc[0], 1);
    assert(!enc.includes(value));
    assert(!enc.equals(yield* seal(key, "alpha", "webhook_secret", value)));
    assert.equal(yield* open(same, "alpha", "webhook_secret", enc), value);
    for (const check of [open(wrong, "alpha", "webhook_secret", enc), open(key, "beta", "webhook_secret", enc),
      open(key, "alpha", "provider_keys", enc), open(key, "alpha", "webhook_secret", enc.subarray(0, -1))]) {
      assert(yield* Effect.isFailure(check));
    }
    enc[0] = 2;
    assert(yield* Effect.isFailure(open(key, "alpha", "webhook_secret", enc)));
  }));
});

test("Worker follows DNS answer types through CNAMEs and accepts either address family alone", async () => {
  const url = "https://hooks.example.com/notify";
  const a = { type: 1, data: "8.8.8.8" }, aaaa = { type: 28, data: "2606:4700:4700::1111" };
  for (const records of [[a], [aaaa], [a, aaaa]]) {
    const target = await Effect.runPromise(workerDestination(url, async input => {
      const type = Number(new URL(String(input)).searchParams.get("type"));
      const answers = records.filter(record => record.type === type);
      if (!answers.length) return Response.json(type === 1 ? { Status: 0 } : { Status: 0, Answer: [] });
      return Response.json({ Status: 0, Answer: [{ type: 5, data: "alias.example.com." }, ...answers] });
    }));
    assert.equal(target.address, records[0]!.data);
  }
});

test("Worker cancels non-200 DNS responses and rejects the target even if the other query succeeds", async () => {
  for (const status of [201, 301, 302, 307, 308]) {
    let cancelled = false;
    const modes: RequestInit["redirect"][] = [];
    const target = workerDestination("https://hooks.example.com", async (input, init) => {
      modes.push(init?.redirect);
      if (new URL(String(input)).searchParams.get("type") === "1") {
        return Response.json({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] });
      }
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }),
        { status, headers: { location: "https://other.example.com/" } });
    });
    assert(await Effect.runPromise(Effect.isFailure(target)));
    assert.deepEqual(modes, ["manual", "manual"]);
    assert(cancelled);
  }
});

test("Worker refuses ambiguous webhook targets, private addresses and mixed DNS answers", async () => {
  const resolve = (ips: string[]) => async () => Response.json({
    Status: 0, Answer: ips.map(data => ({ type: data.includes(":") ? 28 : 1, data })),
  });
  const url = "https://hooks.example.com/notify";
  const publicDns = resolve(["8.8.8.8", "2606:4700:4700::1111"]);
  assert.equal((await Effect.runPromise(workerDestination(url, publicDns))).url.href, url);
  for (const raw of ["http://hooks.example.com", "https://127.1", "https://localhost", "https://[::1]", "https://a.internal"]) {
    assert(await Effect.runPromise(Effect.isFailure(workerDestination(raw, publicDns))));
  }
  assert(await Effect.runPromise(Effect.isFailure(workerDestination(url, resolve([])))));
  for (const ip of ["10.0.0.1", "169.254.169.254", "::ffff:7f00:1", "2001:0DB8::1", "fd00::1",
    "2606:4700::1%eth0", "0168.63.129.16", "168.63.129.16 ", "168.63.129.16", "08.8.8.8", "8.8.8.8 "]) {
    assert(await Effect.runPromise(Effect.isFailure(workerDestination(url, resolve(["8.8.8.8", ip])))));
  }
});

const admin = crypto.randomUUID();
const run = { harness: "codex", model: "gpt-6.3-astra", prompt: "go",
  budget: { maxUsd: 4, softWarnUsd: 3, timeoutMs: 3000 } };

async function exercise(t: TestContext, source?: Transaction | string) {
  const dir = await mkdtemp(join(tmpdir(), "projects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = await Effect.runPromise(encryptionKey(randomSecret().toString("hex")));
  const platform: { codexApiKey?: string; geminiApiKey?: string } = {};
  const provider = crypto.randomUUID(), replacement = crypto.randomUUID(), fallback = crypto.randomUUID();
  const used: string[] = [];
  const modes: string[] = [];
  const shell: (boolean | undefined)[] = [];
  const adapter = Layer.succeed(Harness, {
    kind: "codex",
    run: (ctx, emit) => Effect.sync(() => {
      const { runId } = ctx.config;
      const text = ctx.apiKey!;
      used.push(text);
      modes.push(ctx.environment!.egressMode);
      shell.push(ctx.config.allowShell);
      ctx.trace?.({ [text]: text });
      emit({ type: "text", runId, ts: "", seq: 1, text });
      return { runId, usage: { ...emptyUsage(), costUsdNanos: 100000000 }, durationMs: 1, outcome: "completed" as const };
    }),
  });
  const layer = source ? Layer.merge(PgStoreLayer(source), Layer.succeed(TraceBlobStore, new LocalBlobs(dir))) : LocalStoreLayer(dir);
  const app = await createFetchHandler({ encryptionKey: key, adapters: { codex: adapter, agy: adapter }, platform, adminToken: admin },
    layer, NodeWebhooks, async file => file);
  t.after(() => Effect.runPromise(app.dispose));
  const call = (path: string, method = "GET", data?: unknown, token: string = admin) =>
    app.fetch(new Request("https://test/v1/" + path, { method, body: JSON.stringify(data),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" } }));
  const slug = "acme-" + crypto.randomUUID();
  const path = "projects/" + slug;
  const project = { slug, name: "Acme", defaultProfile: "minimal", monthlyBudgetUsd: 1.25,
    mcpUrls: ["https://example.test/mcp"], providerKeys: { codexApiKey: provider, managedAgentId: "agent_1" } };
  const create = (patch = {}) => call("projects", "POST", { ...project, ...patch });
  const patch = (data: unknown) => call(path, "PATCH", data);
  const verify = (data: unknown) => {
    const raw = JSON.stringify(data);
    for (const value of [provider, replacement, fallback, "agent_1", "apiKeyHash", "providerKeysEnc", "webhookSecretEnc"]) {
      assert(!raw.includes(value));
    }
  };
  assert.equal((await call("projects", "GET", undefined, "wrong")).status, 401);
  assert.equal((await call(path)).status, 404);
  for (const invalid of [{ slug: "a" }, { slug: "bad_slug" }, { slug: "a".repeat(50) }, { name: " " },
    { mcpUrls: ["http://public.example"] }, { webhookUrl: "https://127.1" }, { webhookUrl: "https://user@acme.test" },
    { monthlyBudgetUsd: 0 }, { monthlyBudgetUsd: 1e-10 }, { providerKeys: { unexpected: provider } }, { extra: true }]) {
    const response = await create(invalid);
    assert.equal(response.status, 400);
    verify(await response.json());
  }
  const catalog = "environments";
  const custom = { slug, name: "Custom", imageRef: "registry.example.org/python:v1" };
  assert.equal((await call(catalog, "GET", undefined, "wrong")).status, 401);
  assert.equal((await create({ defaultProfile: slug })).status, 400);
  const added = await call(catalog, "POST", custom);
  assert.equal(added.status, 201);
  assert.deepEqual(await added.json(), { ...custom, egressMode: "restricted", resourceTier: "standard-1",
    allowedHosts: [], enabled: true, allowShell: false, runnerAvailable: false });
  assert.equal((await call(catalog, "POST", custom)).status, 409);
  const optedIn = await call(catalog, "POST", { ...custom, slug: "opt-" + slug, enabled: false, allowShell: true });
  assert.equal(optedIn.status, 201);
  assert.equal((await optedIn.json()).allowShell, true);
  assert.equal((await create({ defaultProfile: slug })).status, 400);
  const edit = (data: unknown, id = slug) => call(catalog + "/" + id, "PATCH", data);
  for (const host of ["*.example.org", "localhost", "local.internal", "a..com", "example.com.",
    "https://example.com", "127.1", "0x7f.0.0.1", "[::1]", "169.254.169.254", "example.org:443", "user@example.org"]) {
    assert.equal((await edit({ allowedHosts: [host] })).status, 400);
  }
  for (const bad of [{}, { slug }, { enabled: 1 }, { allowShell: "true" }, { resourceTier: "large" }, { allowedHosts: [1] }, { egressMode: "open" }]) {
    assert.equal((await edit(bad)).status, 400);
  }
  for (const imageRef of ["https://user:pass@example.org/image", "user:pass@example.org/image", "file:///image"]) {
    assert.equal((await edit({ imageRef })).status, 400);
  }
  assert.equal((await edit({ imageRef: "registry.example.org:5000/repo/image@sha256:" + "a".repeat(64) })).status, 200);
  const changes = { allowedHosts: ["docs.example.org"], resourceTier: "standard-3", enabled: false, allowShell: true, imageRef: "dev" };
  assert.deepEqual(await (await edit(changes)).json(), { ...custom, ...changes, egressMode: "restricted", runnerAvailable: true });
  assert.equal((await create({ defaultProfile: slug })).status, 400);
  const created = await create({ defaultProfile: "light-mcp" });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("cache-control"), "no-store");
  const { project: first, apiKey, webhookSecret } = await created.json();
  assert.equal((await patch({ defaultProfile: slug })).status, 400);
  assert.equal((await call(catalog, "POST", custom, apiKey)).status, 401);
  assert.equal((await call(catalog + "/" + slug, "PATCH", { enabled: true }, apiKey)).status, 401);
  const visible = await (await call(catalog, "GET", undefined, apiKey)).json();
  assert.deepEqual(visible.environments.map((e: { slug: string }) => e.slug), ["browser-office", "dev", "minimal"]);
  assert((await (await call(catalog)).json()).environments.some((e: { slug: string }) => e.slug === slug));
  assert.deepEqual(visible.environments.map((e: { allowShell: boolean }) => e.allowShell), [true, true, false]);
  assert.deepEqual(visible.environments[0], {
    slug: "browser-office", name: "Browser and office", imageRef: "browser-office", resourceTier: "standard-3",
    egressMode: "restricted", allowedHosts: [], enabled: true, allowShell: true, runnerAvailable: true,
  });
  assert.equal(first.defaultProfile, "minimal");
  assert.match(apiKey, /^ap_live_[a-f0-9]{64}$/);
  assert.match(webhookSecret, /^whsec_/);
  assert.equal(first.apiKeyPrefix, apiKey.slice(0, 12));
  assert.equal(first.hasWebhookSecret, true);
  assert.equal(first.providers.codexByok, true);
  assert.equal((await create()).status, 409);
  assert.equal((await call(path, "GET", undefined, apiKey)).status, 401);
  const list = await (await call("projects")).json();
  verify(list);
  assert(!JSON.stringify(list).includes(apiKey) && !JSON.stringify(list).includes(webhookSecret));
  assert.deepEqual(await (await call(path)).json(), first);
  const stored = () => Effect.runPromise(ControlPlaneStore.use(store =>
    store.projects({ slug }).pipe(Effect.map(rows => rows[0]!))).pipe(Effect.provide(layer)));
  const before = await stored();
  assert(before.providerKeysEnc && !before.providerKeysEnc.includes(provider));
  assert.equal(await Effect.runPromise(open(key, before.id, "webhook_secret", before.webhookSecretEnc!)), webhookSecret);
  assert.equal((await call("runs", "POST", { ...run, allowShell: true }, apiKey)).status, 400);
  assert.equal((await call(catalog + "/minimal", "PATCH", { allowShell: true }, apiKey)).status, 401);
  assert.equal((await call("runs", "POST", { ...run, profile: "browser-office" }, apiKey)).status, 400);
  const result = await call("runs", "POST", { ...run, profile: "light-mcp", metadata: { message: provider } }, apiKey);
  assert.equal(result.status, 202);
  const runPath = "runs/" + (await result.json()).runId;
  await app.idle();
  assert(used[0] === provider);
  assert.deepEqual(shell, [false]);
  const read = async (suffix = "") => call(runPath + suffix, "GET", undefined, apiKey);
  const info = await (await read()).json();
  assert.equal(info.maxUsdNanos, 1250000000);
  assert.equal(info.status, "completed");
  verify([info, await (await read("/events")).text(), gunzipSync(await (await read("/trace")).arrayBuffer()).toString()]);
  if (!source) assert(!(await readFile(join(dir, "plane.sqlite"))).includes(provider));
  platform.codexApiKey = fallback;
  const follow = () => call(runPath + "/messages", "POST", { text: "again" }, apiKey);
  assert.equal((await call(runPath + "/messages", "POST", { text: "again", allowShell: true }, apiKey)).status, 400);
  const start = () => call("runs", "POST", run, apiKey);
  assert.equal((await edit({ enabled: false }, "minimal")).status, 200);
  assert.equal((await start()).status, 400);
  assert.equal((await follow()).status, 400);
  assert.equal((await edit({ enabled: true, allowShell: true, egressMode: "unrestricted" }, "minimal")).status, 200);
  const updated = await (await patch({ name: "New name", status: "suspended",
    providerKeys: { managedEnvironmentId: "env_1", codexApiKey: replacement } })).json();
  verify(updated);
  assert.equal(updated.monthSpendUsd, 0.1);
  assert.equal(updated.providers.anthropicManaged, true);
  assert.equal(updated.name, "New name");
  assert.equal((await start()).status, 403);
  assert.equal((await follow()).status, 403);
  assert.equal((await patch({ status: "active", monthlyBudgetUsd: 0.1 })).status, 200);
  assert.equal((await start()).status, 402);
  assert.equal((await follow()).status, 402);
  assert.equal((await patch({ monthlyBudgetUsd: null })).status, 200);
  assert.equal((await follow()).status, 202);
  await app.idle();
  assert(used[1] === replacement);
  const cleared = await (await patch({ providerKeys: { codexApiKey: null, managedAgentId: null }, mcpUrls: [], webhookUrl: null })).json();
  assert.equal(cleared.providers.codexByok, false);
  assert.equal(cleared.providers.anthropicManaged, false);
  assert.equal((await start()).status, 202);
  await app.idle();
  assert(used[2] === fallback);
  assert.deepEqual(shell, [false, true, true]);
  assert.equal((await edit({ allowShell: false }, "minimal")).status, 200);
  assert.equal((await follow()).status, 202);
  await app.idle();
  assert.equal(shell.at(-1), false);
  delete platform.codexApiKey;
  assert.equal((await start()).status, 422);
  const agy = { ...run, harness: "agy", model: "gemini-4-hydrogen-low" };
  const submit = () => call("runs", "POST", agy, apiKey);
  assert.equal((await submit()).status, 422);
  platform.geminiApiKey = fallback;
  for (const geminiApiKey of [provider, replacement, null]) {
    const updated = await (await patch({ providerKeys: { geminiApiKey } })).json();
    assert.equal(updated.providers.geminiByok, !!geminiApiKey);
    verify(updated);
    if (geminiApiKey) {
      const row = await stored();
      assert(row.providerKeysEnc && !row.providerKeysEnc.includes(geminiApiKey));
      assert.equal(JSON.parse(await Effect.runPromise(open(key, row.id, "provider_keys", row.providerKeysEnc))).geminiApiKey,
        geminiApiKey);
    }
    assert.equal((await submit()).status, 202);
    await app.idle();
    assert.equal(used.at(-1), geminiApiKey ?? fallback);
  }
  const filtered = await (await call("runs?harness=agy", "GET", undefined, apiKey)).json();
  assert.equal(filtered.runs.length, 3);
  assert(filtered.runs.every((r: { harness: string }) => r.harness === "agy"));
  verify(filtered);
  const rotated = await call(path + "/rotate-key", "POST");
  assert.equal(rotated.headers.get("cache-control"), "no-store");
  const next = await rotated.json();
  assert.equal(next.apiKeyPrefix, next.apiKey.slice(0, 12));
  assert.equal((await read()).status, 401);
  assert.equal((await call(runPath, "GET", undefined, next.apiKey)).status, 200);
  const hook = await call(path + "/rotate-webhook-secret", "POST");
  assert.equal(hook.headers.get("cache-control"), "no-store");
  const fresh = await hook.json();
  assert(fresh.webhookSecret !== webhookSecret);
  const after = await stored();
  assert.equal(await Effect.runPromise(open(key, after.id, "webhook_secret", after.webhookSecretEnc!)), fresh.webhookSecret);
  assert.equal(await Effect.runPromise(ControlPlaneStore.use(store => store.saveProject(before)).pipe(Effect.provide(layer))), false);
  // Start a turn just before a UTC month boundary, then resume it now.
  const now = new Date();
  const old = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1000;
  const rollover = await (await create({ slug: "roll-" + slug, monthlyBudgetUsd: 0.2 })).json();
  t.mock.timers.enable({ apis: ["Date"], now: old });
  const oldPath = "runs/" + (await (await call("runs", "POST", run, rollover.apiKey)).json()).runId;
  await app.idle();
  t.mock.timers.reset();
  assert.equal((await (await call("projects/roll-" + slug)).json()).monthSpendUsd, 0);
  assert.equal((await call(oldPath + "/messages", "POST", { text: "resume" }, rollover.apiKey)).status, 202);
  await app.idle();
  assert.equal((await (await call("projects/roll-" + slug)).json()).monthSpendUsd, 0.1);
  assert.equal(modes[0], "restricted");
  assert(modes.includes("unrestricted"));
  return after;
}

test("SQLite provisioning, live credentials, BYOK, suspension and UTC budget", async t => { await exercise(t); });

test("SQLite cannot provision an orphaned slug from a legacy database", async t => {
  const dir = await mkdtemp(join(tmpdir(), "legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "plane.sqlite"));
  try {
    db.exec("CREATE TABLE runs(id TEXT PRIMARY KEY, project TEXT, snapshot TEXT); INSERT INTO runs VALUES ('id','demo','{}')");
  } finally { db.close(); }
  const key = await Effect.runPromise(encryptionKey(randomSecret().toString("hex")));
  const app = await createFetchHandler({ encryptionKey: key, adapters: {}, adminToken: admin },
    LocalStoreLayer(dir), NodeWebhooks, async file => file);
  t.after(() => Effect.runPromise(app.dispose));
  const result = await app.fetch(new Request("https://test/v1/projects", {
    method: "POST", headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ slug: "demo", name: "Example", defaultProfile: "minimal" }),
  }));
  assert.equal(result.status, 409);
});

test("PGlite provisioning under non-owner RLS", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  for (const name of (await readdir("migrations")).filter(n => n.endsWith(".sql")).sort()) {
    await db.exec(await readFile(join("migrations", name), "utf8"));
  }
  await db.exec("CREATE ROLE backend NOINHERIT; GRANT agent_plane_admin, agent_plane_tenant TO backend; SET SESSION AUTHORIZATION backend");
  const tx: Transaction = work => Effect.tryPromise({
    try: () => db.transaction(tx => work(async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows)),
    catch: () => new StorageError(),
  });
  await exercise(t, tx);
});

// Point only at a disposable, freshly bootstrapped local database.
const url = process.env.AGENT_PLANE_TEST_BACKEND_URL;
if (url) test("PostgreSQL backend provisioning and tenant isolation", async t => {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  const project = await exercise(t, url);
  const sql = postgres(url, { max: 1 });
  t.after(() => sql.end());
  await sql.unsafe("SET ROLE agent_plane_tenant");
  await sql`SELECT set_config('app.project_id',${project.id},false)`;
  assert.deepEqual((await sql`SELECT slug FROM projects`).map(row => row.slug), [project.slug]);
  assert.deepEqual((await sql`SELECT slug FROM environments ORDER BY slug`).map(row => row.slug), ["browser-office", "dev", "minimal"]);
  await assert.rejects(sql`UPDATE environments SET enabled=true`, /permission denied/);
  await assert.rejects(sql`INSERT INTO environments DEFAULT VALUES`, /permission denied/);
  await assert.rejects(sql`UPDATE projects SET name='forbidden'`, /permission denied/);
  await assert.rejects(sql`INSERT INTO projects DEFAULT VALUES`, /permission denied/);
});

test("SQLite upgrades legacy profiles once and preserves history and operator edits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "plane.sqlite"));
  try {
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, project TEXT, snapshot TEXT);
      INSERT INTO runs VALUES ('id','demo','{"profile":"light-mcp","metadata":{"value":"light-mcp"}}');
      INSERT INTO runs VALUES ('other','demo','{"profile":"studio-heavy"}');`);
  } finally { db.close(); }
  const store = new LocalStore(dir);
  try {
    assert.deepEqual(await Effect.runPromise(store.get("id")), { profile: "minimal", metadata: { value: "light-mcp" } });
    assert.equal((await Effect.runPromise(store.environments(undefined, "studio-heavy")))[0]?.enabled, false);
    await Effect.runPromise(store.patchEnvironment("minimal", { enabled: false }));
    await Effect.runPromise(store.patchEnvironment("dev", { allowShell: false }));
  } finally { store.close(); }
  const reopened = new LocalStore(dir);
  try {
    assert.deepEqual((await Effect.runPromise(reopened.environments("demo"))).map(e => [e.slug, e.allowShell]),
      [["browser-office", true], ["dev", false]]);
  } finally { reopened.close(); }
});

test("SQLite upgrades a version 1 catalog without replacing a custom browser-office environment", async t => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "plane.sqlite"));
  try {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE environments(slug TEXT PRIMARY KEY, name TEXT, image_ref TEXT, egress_mode TEXT,
        resource_tier TEXT, allowed_hosts TEXT DEFAULT '[]', enabled INTEGER DEFAULT 1, updated_at TEXT);
      INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier,enabled) VALUES
        ('dev','Development','dev','restricted','standard-2',1),
        ('browser-office','Custom','custom','restricted','standard-1',0);`);
  } finally { db.close(); }
  const store = new LocalStore(dir);
  try {
    assert.deepEqual((await Effect.runPromise(store.environments())).map(e => [e.slug, e.imageRef, e.enabled, e.allowShell]),
      [["browser-office", "custom", false, false], ["dev", "dev", true, true], ["minimal", "minimal", true, false]]);
  } finally { store.close(); }
});

test("keyrings reject ambiguous entries, invalid IDs and noncanonical keys without echoing input", async () => {
  const raw = randomSecret().toString("base64");
  const entries = Array.from({ length: 9 }, (_, i) => `kid${i}:${raw}`);
  for (const bad of [":" + raw, "a b:" + raw, "🔑:" + raw, "a".repeat(65) + ":" + raw, "k1:", "k1:" + raw.slice(0, -1),
    "k1:" + raw + ":extra", `k1:${raw},k1:${raw}`, `k1:${raw},`, `${raw},k2:${raw}`, `k1:${raw},${raw}`, entries.join(",")]) {
    await assert.rejects(Effect.runPromise(encryptionKey(bad)), { _tag: "CryptoError" });
  }
  await Effect.runPromise(encryptionKey(entries.slice(0, 8).join(",")));
});

test("v2 binds the exact key ID, project and field and reads old v1 and v2 until retirement", async () => {
  const old = randomSecret().toString("hex"), fresh = randomSecret().toString("base64");
  const input = crypto.randomUUID();
  await Effect.runPromise(Effect.gen(function*() {
    const legacy = yield* encryptionKey(old);
    const previous = yield* encryptionKey("k1:" + old);
    const ring = yield* encryptionKey(`k2:${fresh},k1:${old}`);
    const final = yield* encryptionKey("k2:" + fresh);
    for (const key of [legacy, previous]) {
      const enc = yield* seal(key, "alpha", "webhook_secret", input);
      assert.equal(yield* open(ring, "alpha", "webhook_secret", enc), input);
      assert(yield* Effect.isFailure(open(final, "alpha", "webhook_secret", enc)));
    }
    const enc = yield* seal(ring, "alpha", "webhook_secret", input);
    assert.deepEqual(enc.subarray(0, 4), Buffer.of(2, 2, 107, 50));
    assert.equal(enc.length, input.length + 32);
    assert.equal(yield* open(final, "alpha", "webhook_secret", enc), input);
    const sameBytes = yield* encryptionKey(`k2:${fresh},k3:${fresh}`);
    const swapped = yield* encryptionKey(`k2:${old},k3:${fresh}`);
    const tampered = Buffer.from(enc);
    tampered.write("k3", 2);
    for (const check of [
      open(sameBytes, "alpha", "webhook_secret", tampered), open(swapped, "alpha", "webhook_secret", enc),
      open(ring, "beta", "webhook_secret", enc), open(ring, "alpha", "provider_keys", enc),
      open(ring, "alpha", "webhook_secret", enc.subarray(0, -1)), open(ring, "alpha", "webhook_secret", Buffer.of(2)),
    ]) assert(yield* Effect.isFailure(check));
  }));
});
