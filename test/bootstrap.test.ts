import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { Context, Effect, Layer } from "effect";
import { bootstrap, bootstrapDatabase } from "../scripts/bootstrap.ts";
import { StorageError } from "../src/errors.ts";
import { hash } from "../src/server/config.ts";
import { createFetchHandler } from "../src/server/fetch.ts";
import { NodeWebhooks } from "../src/server/webhooks.ts";
import { migrate, type MigrationDatabase } from "../src/storage/migrate.ts";
import { ControlPlaneStore } from "../src/storage/index.ts";
import { encryptionKey, open } from "../src/storage/crypto.ts";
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

  await db.exec("SET SESSION AUTHORIZATION plane_backend");
  const transact: Transaction = work => Effect.tryPromise({
    try: () => db.transaction(tx => work(async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows)),
    catch: () => new StorageError(),
  });
  const context = await Effect.runPromise(Effect.scoped(Layer.build(PgStoreLayer(transact))));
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
