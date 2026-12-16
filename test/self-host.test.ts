import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { createControlServer } from "../src/server/http.ts";
import { selfHostConfig } from "../src/server/self-host.ts";
import { randomSecret } from "../src/storage/crypto.ts";
import { DiskBlobStoreLayer } from "../src/storage/disk-store.ts";
import { LocalStoreLayer } from "../src/storage/local-store.ts";
import { TraceBlobStore } from "../src/storage/index.ts";

test("self-host requires admin, runtime login, encryption and private runner configuration", async () => {
  const env = {
    ADMIN_TOKEN: crypto.randomUUID(), RUNNER_SECRET: crypto.randomUUID(), ENCRYPTION_KEY: randomSecret().toString("hex"),
    DATABASE_URL: "postgres://plane_backend:" + crypto.randomUUID() + "@postgres/plane",
    RUNNER_ENVIRONMENTS: "minimal=http://runner-minimal:8080",
  };
  const read = (changes: NodeJS.ProcessEnv) => Effect.runPromise(selfHostConfig({ ...env, ...changes }));
  const { options, port, host, dir } = await read({});
  assert.equal(options.localInspector, false);
  assert.equal(options.adminToken, env.ADMIN_TOKEN);
  assert.deepEqual([port, host, dir], [8787, "0.0.0.0", "/data/traces"]);
  const ring = `k2:${randomSecret().toString("base64")},k1:${env.ENCRYPTION_KEY}`;
  assert.equal((await read({ ENCRYPTION_KEY: ring })).options.encryptionKey.primary, "k2");
  await assert.rejects(read({ ENCRYPTION_KEY: ring + "," }), { message: "Invalid or missing ENCRYPTION_KEY" });
  const gemini = crypto.randomUUID();
  const custom = await read({ GEMINI_API_KEY: gemini, RUNNER_ENVIRONMENTS: env.RUNNER_ENVIRONMENTS + ",data-py=http://python:8080",
    PUBLIC_ORIGIN: "https://plane.example.org" });
  assert.equal(custom.options.platform.geminiApiKey, gemini);
  assert(custom.options.adapters.agy);
  const value = { slug: "data-py", name: "Data", imageRef: "minimal", enabled: true, allowShell: false,
    resourceTier: "standard-1", egressMode: "restricted", allowedHosts: [] } as const;
  assert(!options.runnerAvailable(value));
  assert(custom.options.runnerAvailable(value));
  assert(!custom.options.runnerAvailable({ ...value, slug: "constructor" }));
  for (const name of Object.keys(env)) await assert.rejects(read({ [name]: "" }), new RegExp(name));
  for (const changes of [
    { MAX_ACTIVE_TURNS: "0" }, { MAX_PROJECT_TURNS: "-1" }, { MAX_SSE_STREAMS: "1.5" },
    { PORT: "65536" }, { PORT: "1.5" }, { HOST: " " }, { TRACES_DIR: "../" }, { ENCRYPTION_KEY: "invalid" },
    { DATABASE_URL: env.DATABASE_URL.replace("plane_backend", "postgres") },
    { DATABASE_URL: env.DATABASE_URL + "?user=postgres" }, { PUBLIC_ORIGIN: "http://proxy" },
    { RUNNER_ENVIRONMENTS: "aa=http://user:pass@runner" }, { RUNNER_ENVIRONMENTS: "aa=file:///tmp" },
    { RUNNER_ENVIRONMENTS: "aa=http://a,aa=http://b" }, { RUNNER_ENVIRONMENTS: "a_a=http://a" },
    { RUNNER_ENVIRONMENTS: "aa=https://runner/path" }, { ADMIN_TOKEN: " " }, { CODEX_API_KEY: "test\n" }, { GEMINI_API_KEY: "invalid key" },
  ]) await assert.rejects(read(changes), new RegExp(Object.keys(changes)[0]!));
});

test("disk traces replace private files and reject traversal and symlinks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "traces-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = "alpha/run-1/raw.ndjson.gz";
  const data = gzipSync('"one"\n');
  const layer = DiskBlobStoreLayer(dir);
  const get = (path: string) => Effect.runPromise(TraceBlobStore.use(store => store.get(path)).pipe(Effect.provide(layer)));
  const put = (path: string, value = data) => Effect.runPromise(
    TraceBlobStore.use(store => store.put(path, value)).pipe(Effect.provide(layer)));
  assert.equal(await get(key), undefined);
  await put(key);
  assert.deepEqual(await get(key), data);
  await put(key, gzipSync('"two"\n'));
  assert.deepEqual(await get(key), gzipSync('"two"\n'));
  assert.equal((await stat(join(dir, key))).mode & 0o777, 0o600);
  await symlink(join(dir, "alpha"), join(dir, "alias"));
  await symlink(join(dir, "alpha/run-1"), join(dir, "alpha/link"));
  for (const bad of ["/" + key, "../" + key, "alpha/../raw.ndjson.gz", "alpha\\run/raw.ndjson.gz",
    "alpha/%2e%2e/raw.ndjson.gz", "alias/run-1/raw.ndjson.gz", "alpha/link/raw.ndjson.gz", key + ".tmp"]) {
    await assert.rejects(get(bad));
    await assert.rejects(put(bad));
  }
  await rm(join(dir, key));
  await symlink(join(dir, "alpha"), join(dir, key));
  await assert.rejects(get(key));
});

test("self-host protects loopback, checks proxy origins and rejects missing profiles before admission", async t => {
  const dir = await mkdtemp(join(tmpdir(), "self-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = "https://plane.example.org";
  const { options } = await Effect.runPromise(selfHostConfig({
    ADMIN_TOKEN: crypto.randomUUID(), RUNNER_SECRET: crypto.randomUUID(), ENCRYPTION_KEY: randomSecret().toString("hex"),
    DATABASE_URL: "postgres://plane_backend:" + crypto.randomUUID() + "@postgres/plane",
    RUNNER_ENVIRONMENTS: "minimal=http://runner-minimal:8080", PUBLIC_ORIGIN: origin,
  }));
  const app = await createControlServer(options, LocalStoreLayer(dir));
  t.after(() => app.close());
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  for (const route of ["/ui", "/v1/projects"]) {
    assert.equal((await fetch(base + route)).status, 401);
  }
  const headers = { authorization: "Bearer " + options.adminToken, "content-type": "application/json", origin };
  const create = (origin: string) => fetch(base + "/v1/projects", {
    method: "POST", headers: { ...headers, origin },
    body: JSON.stringify({ slug: "demo", name: "Demo", defaultProfile: "dev" }),
  });
  assert.equal((await create("https://other.example.org")).status, 403);
  const response = await create(origin);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Environment unavailable" });
});
