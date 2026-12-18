import { capacity } from "./config.ts";
import { access, constants, mkdir } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { Effect, Layer } from "effect";
import { runnerOrigins } from "./runner-origins.ts";
import type { Environment } from "../contracts/environments.ts";
import { ProvisionError } from "../errors.ts";
import { HttpContainerHarnessLayer, runnerTransport } from "../runner/http-container-harness.ts";
import { encryptionKey } from "../storage/crypto.ts";
import { DiskBlobStoreLayer } from "../storage/disk-store.ts";
import { PgStoreLayer } from "../storage/pg-store.ts";
import { createControlServer } from "./http.ts";

const invalid = (name: string) => new ProvisionError({ message: "Invalid or missing " + name });

function config(env: NodeJS.ProcessEnv) {
  function token(name: string) {
    const value = env[name];
    if (!value || !/^[!-~]{1,4096}$/.test(value)) throw invalid(name);
    return value;
  }
  function publicOrigin() {
    const raw = token("PUBLIC_ORIGIN");
    const url = URL.parse(raw);
    if (!url || !/^https:\/\/[^/?#@\\]+\/?$/.test(raw)) throw invalid("PUBLIC_ORIGIN");
    return url.origin;
  }

  const database = token("DATABASE_URL");
  const db = URL.parse(database);
  if (!db || !["postgres:", "postgresql:"].includes(db.protocol) || db.username !== "plane_backend" ||
      !db.password || !db.hostname || db.pathname.length < 2 || db.hash || db.searchParams.has("user")) {
    throw invalid("DATABASE_URL");
  }
  const port = env.PORT ?? "8787";
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw invalid("PORT");
  const host = env.HOST ?? "0.0.0.0";
  if (!isIP(host) && host !== "localhost") throw invalid("HOST");
  const dir = env.TRACES_DIR ?? "/data/traces";
  if (!isAbsolute(dir) || dir.includes("\0")) throw invalid("TRACES_DIR");
  const origins = runnerOrigins(env.RUNNER_ENVIRONMENTS);
  const transport = runnerTransport(token("RUNNER_SECRET"), origins);
  return {
    database, dir, port: Number(port), host,
    options: {
      adminToken: token("ADMIN_TOKEN"), localInspector: false,
      publicOrigin: env.PUBLIC_ORIGIN ? publicOrigin() : undefined,
      limits: capacity(env),
      retainGoogleInteractions: env.GOOGLE_MANAGED_RETAIN_INTERACTIONS === "true",
      platform: {
        openaiManagedApiKey: env.OPENAI_MANAGED_API_KEY ? token("OPENAI_MANAGED_API_KEY") : undefined,
        googleManagedApiKey: env.GOOGLE_MANAGED_API_KEY ? token("GOOGLE_MANAGED_API_KEY") : undefined,
        geminiApiKey: env.GEMINI_API_KEY ? token("GEMINI_API_KEY") : undefined,
        codexApiKey: env.CODEX_API_KEY ? token("CODEX_API_KEY") : undefined,
        anthropicApiKey: env.ANTHROPIC_API_KEY ? token("ANTHROPIC_API_KEY") : undefined,
      },
      runnerAvailable: ({ slug }: Environment) => Object.hasOwn(origins, slug),
      adapters: {
        agy: HttpContainerHarnessLayer("agy", transport),
        codex: HttpContainerHarnessLayer("codex", transport),
        "claude-sdk": HttpContainerHarnessLayer("claude-sdk", transport),
      },
    },
  };
}

export const selfHostConfig = Effect.fnUntraced(function*(env: NodeJS.ProcessEnv) {
  const settings = yield* Effect.try({
    try: () => config(env), catch: e => e instanceof ProvisionError ? e : invalid("configuration"),
  });
  const key = yield* encryptionKey(env.ENCRYPTION_KEY ?? "").pipe(Effect.mapError(() => invalid("ENCRYPTION_KEY")));
  return { ...settings, options: { ...settings.options, encryptionKey: key } };
});

const serve = Effect.gen(function*() {
  const { database, dir, port, host, options } = yield* selfHostConfig(process.env);
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await access(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    },
    catch: () => invalid("TRACES_DIR"),
  });
  const storage = Layer.merge(PgStoreLayer(database), DiskBlobStoreLayer(dir));
  const app = yield* Effect.acquireRelease(Effect.tryPromise({
    try: () => createControlServer(options, storage),
    catch: () => new ProvisionError({ message: "Control plane startup failed. Check database and migrations." }),
  }), app => Effect.promise(app.close));
  yield* Effect.callback<void, ProvisionError>(resume => {
    const stop = () => resume(Effect.void);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    app.server.once("error", () => resume(Effect.fail(new ProvisionError({ message: "HTTP server failed" }))));
    app.server.listen(port, host);
    return Effect.sync(() => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    });
  });
});

if (import.meta.main) {
  await Effect.runPromise(Effect.scoped(serve)).catch(error => {
    console.error(error instanceof ProvisionError ? error.message : "Control plane failed");
    process.exitCode = 1;
  });
}
