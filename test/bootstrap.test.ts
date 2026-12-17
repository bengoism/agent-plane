import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { Context, Effect, Layer } from "effect";
import { bootstrap, bootstrapDatabase } from "../scripts/bootstrap.ts";
import { rekey } from "../scripts/rekey.ts";
import { emptyUsage } from "../src/contracts/usage.ts";
import { Harness } from "../src/runner/harness.ts";
import { delivery, WebhookDispatcher } from "../src/server/dispatcher.ts";
import { StorageError } from "../src/errors.ts";
import { hash } from "../src/server/config.ts";
import { createFetchHandler } from "../src/server/fetch.ts";
import { NodeWebhooks } from "../src/server/webhooks.ts";
import { migrate, type MigrationDatabase } from "../src/storage/migrate.ts";
import { ControlPlaneStore } from "../src/storage/index.ts";
import { encryptionKey, open, randomSecret, seal } from "../src/storage/crypto.ts";
import { PgStoreLayer, type Transaction } from "../src/storage/pg-store.ts";
import { R2BlobStoreLayer } from "../src/storage/r2-store.ts";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "agent-plane-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new PGlite();
  t.after(() => db.close());
  const database: MigrationDatabase = work => db.transaction(tx => work({
    query: async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows,
    exec: async sql => { await tx.exec(sql); },
  }));
  return { db, database, dir, out: join(dir, "private", "bootstrap.env") };
}

async function backend(db: PGlite) {
  await db.exec("SET SESSION AUTHORIZATION plane_backend");
  const transact: Transaction = work => Effect.tryPromise({
    try: () => db.transaction(tx => work(async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows)),
    catch: () => new StorageError(),
  });
  return Effect.runPromise(Effect.scoped(Layer.build(PgStoreLayer(transact))));
}

test("migrate sorts files, rolls back the batch and ledger, skips repeats and rejects drift", async t => {
  const { db, database, dir } = await setup(t);
  const run = (status = false) => Effect.runPromise(migrate(database, { dir, status }));
  const a = join(dir, "01.sql");
  const b = join(dir, "02.sql");
  await writeFile(b, "INSERT INTO missing VALUES (1);");
  await writeFile(a, "BEGIN; CREATE TABLE example (n int); COMMIT;");
  assert.deepEqual(await run(true), ["pending 01.sql", "pending 02.sql"]);
  await assert.rejects(run(), /Failed to apply 02.sql/);
  assert.deepEqual((await db.query("SELECT to_regclass('example') AS t, to_regclass('agent_plane_migrations') AS m")).rows,
    [{ t: null, m: null }]);
  await writeFile(b, "INSERT INTO example VALUES (1); COMMIT; SELECT * FROM missing;");
  await assert.rejects(run(), /Failed to apply 02.sql/);
  assert.deepEqual((await db.query("SELECT to_regclass('example') AS t")).rows, [{ t: null }]);
  await writeFile(b, "INSERT INTO example VALUES (1);");
  assert.deepEqual(await run(), ["installed 01.sql", "installed 02.sql"]);
  assert.deepEqual(await run(), ["applied 01.sql", "applied 02.sql"]);
  assert.deepEqual(await run(true), await run());
  assert.deepEqual((await db.query("SELECT * FROM example")).rows, [{ n: 1 }]);
  await writeFile(a, "SELECT 1;");
  await assert.rejects(run(), /Checksum mismatch for 01.sql/);
  await assert.rejects(run(true), /Checksum mismatch/);
  await rm(a);
  await assert.rejects(run(), /missing locally/);
});

test("bootstrap reuses private credentials, hashes raw bytes and authenticates through PgStoreLayer and Fetch", async t => {
  const { db, database, out } = await setup(t);
  const run = (force = false, projects = ["alpha:dev,beta:minimal"]) => Effect.runPromise(bootstrap(database, { out, force, projects }));
  await run();
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  const file = await readFile(out, "utf8");
  const env = parseEnv(file);
  assert(/^ap_live_[0-9a-f]{64}$/.test(env.PROJECT_ALPHA_API_KEY!));
  assert(env.PROJECT_ALPHA_API_KEY !== env.PROJECT_BETA_API_KEY);
  const key = await Effect.runPromise(encryptionKey(env.ENCRYPTION_KEY!));
  await assert.rejects(run(), /Output exists/);
  await run(true);
  assert(file === await readFile(out, "utf8"));
  assert.deepEqual((await db.query("SELECT slug, default_profile, octet_length(api_key_hash) AS bytes FROM projects ORDER BY slug")).rows,
    [{ slug: "alpha", default_profile: "dev", bytes: 32 }, { slug: "beta", default_profile: "minimal", bytes: 32 }]);
  await db.exec("INSERT INTO environments(slug,name,image_ref,egress_mode) VALUES ('custom','Custom','other','restricted')");
  await assert.rejects(run(true, ["alpha:custom"]), /Environment unavailable/);
  await assert.rejects(run(true, ["alpha:unknown"]), /Environment unavailable/);
  await Effect.runPromise(bootstrap(database, { out, force: true, projects: ["third:custom"],
    runnerEnvironments: "custom=http://runner-custom:8080" }));
  const updated = parseEnv(await readFile(out, "utf8"));
  assert(updated.PROJECT_ALPHA_API_KEY === env.PROJECT_ALPHA_API_KEY && updated.PROJECT_THIRD_API_KEY);
  assert.equal(updated.ENCRYPTION_KEY, env.ENCRYPTION_KEY);

  const context = await backend(db);
  const rows = await Effect.runPromise(Context.get(context, ControlPlaneStore).projects());
  assert(rows[0]!.apiKeyHash.equals(hash(env.PROJECT_ALPHA_API_KEY!)));
  assert.equal(await Effect.runPromise(open(key, rows[0]!.id, "webhook_secret", rows[0]!.webhookSecretEnc!)), env.PROJECT_ALPHA_WEBHOOK_SECRET);
  const r2 = R2BlobStoreLayer({ async put() {}, async delete() {}, async get() { return null; } });
  const app = await createFetchHandler({ encryptionKey: key, adapters: {}, adminToken: env.ADMIN_TOKEN },
    Layer.merge(Layer.succeedContext(context), r2), NodeWebhooks, async file => file);
  t.after(() => Effect.runPromise(app.dispose));
  const get = (key: string) => app.fetch(new Request("https://test/v1/runs", { headers: { authorization: "Bearer " + key } }));
  assert.equal((await get(env.PROJECT_ALPHA_API_KEY!)).status, 200);
  assert.equal((await get(env.PROJECT_BETA_API_KEY!)).status, 200);
  assert.equal((await get("invalid")).status, 401);
});

test("bootstrap isolates SQL metacharacters, rejects symlinks and rolls back unsafe changes", async t => {
  const { db, database, dir, out } = await setup(t);
  const password = "quote'\\; DROP TABLE projects; --";
  const run = (force = false) => Effect.runPromise(bootstrap(database, { out, force, password }));
  await run();
  assert(parseEnv(await readFile(out, "utf8")).PLANE_BACKEND_PASSWORD === password);
  assert.equal((await db.query("SELECT * FROM projects")).rows.length, 0);
  await Effect.runPromise(bootstrap(database, { out, force: true, projects: ["alpha:minimal,beta:dev"] }));
  assert.deepEqual((await db.query("SELECT rolcanlogin, rolinherit, rolbypassrls FROM pg_roles WHERE rolname='plane_backend'")).rows,
    [{ rolcanlogin: true, rolinherit: false, rolbypassrls: false }]);
  const alias = join(dir, "alias");
  await symlink(out, alias);
  await assert.rejects(Effect.runPromise(bootstrap(database, { out: alias, force: true })), /0600/);
  await assert.rejects(Effect.runPromise(bootstrap(database, { out: join(dir, "other"), password })), /original bootstrap file/);
  await db.exec("GRANT agent_plane_admin TO plane_backend WITH INHERIT TRUE");
  await assert.rejects(run(true), /unsafe backend role memberships/);
  await db.exec("ALTER ROLE plane_backend BYPASSRLS");
  await assert.rejects(run(true), /privileged/);
  assert.equal((await db.query("SELECT * FROM projects")).rows.length, 2);
});

test("database-only bootstrap repeats without changing existing projects or generating credentials", async t => {
  const { db, database, out } = await setup(t);
  const env = { PLANE_BACKEND_PASSWORD: crypto.randomUUID(), ENCRYPTION_KEY: "ab".repeat(32) };
  const run = () => Effect.runPromise(bootstrapDatabase(database, env));
  await assert.rejects(Effect.runPromise(bootstrapDatabase(database, {})), /PLANE_BACKEND_PASSWORD/);
  await run();
  assert.equal((await db.query("SELECT * FROM projects")).rows.length, 0);
  await assert.rejects(stat(out), { code: "ENOENT" });
  await Effect.runPromise(bootstrap(database, { out, password: env.PLANE_BACKEND_PASSWORD,
    encryptionKey: env.ENCRYPTION_KEY, projects: ["alpha:minimal"] }));
  const before = (await db.query("SELECT * FROM projects")).rows;
  assert((await run()).every(line => line.startsWith("applied ")));
  assert.deepEqual((await db.query("SELECT * FROM projects")).rows, before);
});

test("bootstrap reuses a named keyring and rejects conflicting or invalid overrides", async t => {
  const { database, out } = await setup(t);
  const primary = "k2:" + randomSecret().toString("base64");
  const ring = primary + ",k1:" + randomSecret().toString("hex");
  const run = (force: boolean, encryptionKey?: string) =>
    Effect.runPromise(bootstrap(database, { out, projects: ["alpha:minimal"], force, encryptionKey }));
  await assert.rejects(run(false, ring + ","), { message: "Invalid ENCRYPTION_KEY" });
  await run(false, ring);
  const file = await readFile(out, "utf8");
  await run(true);
  await run(true, ring);
  await assert.rejects(run(true, primary), { message: "ENCRYPTION_KEY differs from bootstrap file" });
  assert(file === await readFile(out, "utf8") && parseEnv(file).ENCRYPTION_KEY === ring);
});

test("backend rekeys both project fields and authenticates runs, signed hooks and follow-ups with only k2", async t => {
  const { db, database, out } = await setup(t);
  await Effect.runPromise(bootstrap(database, { out, projects: ["alpha:minimal,beta:minimal"] }));
  const env = parseEnv(await readFile(out, "utf8"));
  const old = await Effect.runPromise(encryptionKey(env.ENCRYPTION_KEY!));
  const primary = "k2:" + randomSecret().toString("base64");
  const ring = primary + ",k1:" + env.ENCRYPTION_KEY;
  const context = await backend(db);
  const store = Context.get(context, ControlPlaneStore);
  const read = () => Effect.runPromise(store.projects());
  const [project] = await read();
  const provider = crypto.randomUUID();
  assert(project);
  project.webhookUrl = "https://hooks.example.org/notify";
  project.providerKeysEnc = await Effect.runPromise(seal(old, project.id, "provider_keys", JSON.stringify({ codexApiKey: provider })));
  assert(await Effect.runPromise(store.saveProject(project)));
  const before = await read();
  const run = (raw: string, ...args: string[]) => Effect.runPromise(rekey(database, { ENCRYPTION_KEY: raw }, args));
  await assert.rejects(run(primary), /Rekey failed/);
  await assert.rejects(run(ring, "--dry"), /Usage/);
  const preview = ["Projects scanned: 2. Fields scanned: 3. Would re-encrypt: 3. Already current: 0."];
  assert.deepEqual(await run(ring, "--dry-run"), preview);
  assert.deepEqual(await Effect.runPromise(rekey(database, { ENCRYPTION_KEY: ring, npm_config_dry_run: "true" }, [])), preview);
  assert.deepEqual(await read(), before);
  assert.deepEqual(await run(ring), ["Projects scanned: 2. Fields scanned: 3. Re-encrypted: 3. Already current: 0."]);
  const after = await read();
  assert(!await Effect.runPromise(store.saveProject(before[0]!)));
  assert.deepEqual(await run(ring), ["Projects scanned: 2. Fields scanned: 3. Re-encrypted: 0. Already current: 3."]);
  assert.deepEqual(await run(primary), await run(ring));
  await assert.rejects(run("k2:" + randomSecret().toString("hex"), "--dry-run"), /Rekey failed/);
  assert.deepEqual(await read(), after);

  // A partial rotation must preserve an already current field byte for byte.
  const previous = await Effect.runPromise(encryptionKey("k1:" + env.ENCRYPTION_KEY));
  const webhookSecretEnc = await Effect.runPromise(seal(previous, project.id, "webhook_secret", env.PROJECT_ALPHA_WEBHOOK_SECRET!));
  assert(await Effect.runPromise(store.saveProject({ ...after[0]!, webhookSecretEnc })));
  const mixed = await read();
  await assert.rejects(run(primary), /Rekey failed/);
  assert.deepEqual(await read(), mixed);
  assert.deepEqual(await run(ring), ["Projects scanned: 2. Fields scanned: 3. Re-encrypted: 1. Already current: 2."]);
  assert.deepEqual((await read())[0]!.providerKeysEnc, after[0]!.providerKeysEnc);

  const used: string[] = [], signatures: boolean[] = [];
  const adapter = Layer.succeed(Harness, {
    kind: "codex",
    run: ctx => Effect.sync(() => {
      used.push(ctx.apiKey!);
      return { runId: ctx.config.runId, usage: emptyUsage(), durationMs: 1, outcome: "completed" as const };
    }),
  });
  const hooks = Layer.succeed(WebhookDispatcher, {
    destination: raw => Effect.succeed({ url: new URL(raw), host: "hooks.example.org", address: "127.0.0.1" }),
    deliver: delivery((_target, headers, body) => Effect.sync(() => {
      const key = Buffer.from(env.PROJECT_ALPHA_WEBHOOK_SECRET!.slice(6), "base64");
      const data = `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`;
      signatures.push(headers["webhook-signature"] === "v1," + createHmac("sha256", key).update(data).digest("base64"));
    })),
  });
  const blobs = R2BlobStoreLayer({ async put() {}, async delete() {}, async get() { return null; } });
  const app = await createFetchHandler({ encryptionKey: await Effect.runPromise(encryptionKey(primary)), adapters: { codex: adapter } },
    Layer.merge(Layer.succeedContext(context), blobs), hooks, async file => file);
  t.after(() => Effect.runPromise(app.dispose));
  const post = async (path: string, body: unknown) => {
    const response = await app.fetch(new Request("https://test/v1/runs" + path, { method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + env.PROJECT_ALPHA_API_KEY, "content-type": "application/json" } }));
    assert.equal(response.status, 202);
    await app.idle();
    return response.json();
  };
  const { runId } = await post("", { harness: "codex", model: "gpt-6.3-astra", prompt: "go",
    budget: { maxUsd: 4, softWarnUsd: 3, timeoutMs: 3000 } });
  await post("/" + runId + "/messages", { text: "again" });
  assert(used.length === 2 && used.every(value => value === provider));
  assert.deepEqual(signatures, [true, true]);
});
