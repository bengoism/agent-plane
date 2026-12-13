import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Effect } from "effect";
import { canonicalProfile, slugPattern, stockImage } from "../src/contracts/environments.ts";
import { ProvisionError } from "../src/errors.ts";
import { encryptionKey, seal, newCredentials } from "../src/storage/crypto.ts";
import { runnerOrigins } from "../src/server/runner-origins.ts";
import { hash } from "../src/server/config.ts";
import { migrate, type MigrationDatabase, type MigrationTx } from "../src/storage/migrate.ts";
import { runCli } from "./migrate.ts";

interface Options {
  out: string;
  force?: boolean;
  projects?: string[];
  runnerEnvironments?: string;
  password?: string;
  encryptionKey?: string;
}

const secret = () => randomBytes(32).toString("hex");
const fail = (message: string): never => { throw new ProvisionError({ message }); };
function profiles(args: string[] = []) {
  const result = new Map<string, string>();
  for (const spec of args.flatMap(a => a.split(","))) {
    const [slug, profile, extra] = spec.split(":");
    if (!slug || !profile || extra !== undefined || !slugPattern.test(slug) || !slugPattern.test(profile) || result.has(slug)) {
      fail("Use --projects alpha:minimal,beta:dev (one entry per slug)");
    }
    result.set(slug!, canonicalProfile(profile!));
  }
  return result;
}

// PostgreSQL role DDL cannot bind a password. Send only a SCRAM verifier
// (fixed punctuation, numbers and base64), never plaintext in SQL or logs.
function verifier(password: string) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const key = (label: string) => createHmac("sha256", salted).update(label).digest();
  const stored = createHash("sha256").update(key("Client Key")).digest("base64");
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${key("Server Key").toString("base64")}`;
}

async function previous({ out, force }: Options, signal: AbortSignal) {
  const stat = await lstat(out).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return {};
  if (!force) fail("Output exists. Use --force to reuse its credentials");
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
    fail("Expected an owned, private 0600 bootstrap file");
  }
  const env = parseEnv(await readFile(out, { encoding: "utf8", signal }));
  if (!env.ADMIN_TOKEN || !env.RUNNER_SECRET || !env.PLANE_BACKEND_PASSWORD || !env.ENCRYPTION_KEY) {
    fail("Invalid bootstrap file");
  }
  return env;
}

function serialize(env: Record<string, string>) {
  const text = Object.keys(env).sort().map(name => {
    const value = env[name]!;
    const quote = ["'", '"', "`"].find(q => !value.includes(q));
    if (!quote || /[\r\n]/.test(value)) fail("Cannot encode value in bootstrap file");
    return `${name}=${quote}${value}${quote}\n`;
  }).join("");
  const parsed = parseEnv(text);
  if (Object.entries(env).some(([k, v]) => parsed[k] !== v)) fail("Cannot round-trip bootstrap file");
  return text;
}

async function configureRole(tx: MigrationTx, password: string, supplied: boolean) {
  if (!/^[ -~]+$/.test(password)) fail("Expected a nonempty printable ASCII backend password");
  const roles = await tx.query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
    FROM pg_roles WHERE rolname='plane_backend'`);
  if (roles[0] && Object.values(roles[0]).some(Boolean)) fail("Refusing to reuse a privileged backend role");
  if (roles.length && !supplied) {
    fail("Existing role requires the original bootstrap file or PLANE_BACKEND_PASSWORD");
  }
  // ALTER ... NOBYPASSRLS needs elevated privileges even when already false.
  await tx.exec(`${roles.length ? "ALTER" : "CREATE"} ROLE plane_backend
    LOGIN NOINHERIT ${roles.length ? "" : "NOBYPASSRLS"} PASSWORD '${verifier(password)}'`);
  await tx.exec("GRANT agent_plane_admin, agent_plane_tenant TO plane_backend");
  // Since PostgreSQL 16, NOINHERIT is only the default for *new* grants.
  // Read optional columns through JSON to support older clusters as well.
  const unsafe = await tx.query(`SELECT 1 FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid WHERE m.member = 'plane_backend'::regrole AND (
      r.rolname NOT IN ('agent_plane_admin', 'agent_plane_tenant') OR m.admin_option
      OR (to_jsonb(m)->>'inherit_option')::boolean OR NOT (to_jsonb(m)->>'set_option')::boolean
    )`);
  if (unsafe.length) fail("Refusing unsafe backend role memberships");
}

// Compose owns its secrets. Never seed projects or publish another credentials file.
export const bootstrapDatabase = Effect.fnUntraced(function*(database: MigrationDatabase, env: NodeJS.ProcessEnv) {
  const password = env.PLANE_BACKEND_PASSWORD;
  if (!password) return yield* new ProvisionError({ message: "Set PLANE_BACKEND_PASSWORD" });
  yield* encryptionKey(env.ENCRYPTION_KEY ?? "").pipe(Effect.mapError(() => new ProvisionError({ message: "Invalid ENCRYPTION_KEY" })));
  return yield* migrate(database, { bootstrap: tx => configureRole(tx, password, true) });
});

export const bootstrap = Effect.fnUntraced(function*(database: MigrationDatabase, options: Options) {
  const dir = dirname(options.out);
  const stage = yield* Effect.acquireRelease(Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return mkdtemp(join(dir, ".bootstrap-"));
    },
    catch: () => new ProvisionError({ message: "Cannot prepare bootstrap output" }),
  }), path => Effect.promise(() => rm(path, { recursive: true, force: true })));

  const saved = yield* Effect.tryPromise({
    try: signal => previous(options, signal),
    catch: e => e instanceof ProvisionError ? e : new ProvisionError({ message: "Cannot read bootstrap output" }),
  });
  const projects = yield* Effect.try({
    try: () => profiles(options.projects), catch: () => new ProvisionError({ message: "Expected unique slug:profile entries" }),
  });
  const password = options.password ?? saved.PLANE_BACKEND_PASSWORD ?? secret();
  const raw = options.encryptionKey ?? saved.ENCRYPTION_KEY ?? secret();
  if (saved.ENCRYPTION_KEY && raw !== saved.ENCRYPTION_KEY) {
    return yield* new ProvisionError({ message: "ENCRYPTION_KEY differs from bootstrap file" });
  }
  const master = yield* encryptionKey(raw).pipe(Effect.mapError(() => new ProvisionError({ message: "Invalid ENCRYPTION_KEY" })));
  const env: Record<string, string> = {
    ...saved, ADMIN_TOKEN: saved.ADMIN_TOKEN ?? secret(), RUNNER_SECRET: saved.RUNNER_SECRET ?? secret(),
    ENCRYPTION_KEY: raw, PLANE_BACKEND_PASSWORD: password,
  };
  const seeds: string[][] = [];
  for (const [slug, profile] of projects) {
    const prefix = "PROJECT_" + slug.toUpperCase().replaceAll("-", "_");
    const fresh = newCredentials();
    const key = env[prefix + "_API_KEY"] ??= fresh.apiKey;
    const webhook = env[prefix + "_WEBHOOK_SECRET"] ??= fresh.webhookSecret;
    const enc = yield* seal(master, slug, "webhook_secret", webhook).pipe(
      Effect.mapError(() => new ProvisionError({ message: "Cannot protect webhook" })));
    seeds.push([slug, profile, hash(key).toString("hex"), key.slice(0, 12), enc.toString("hex")]);
  }

  return yield* migrate(database, { bootstrap: async (tx, signal) => {
    if (JSON.stringify(await previous(options, signal)) !== JSON.stringify(saved)) fail("Bootstrap output changed");
    await configureRole(tx, password, !!(saved.PLANE_BACKEND_PASSWORD || options.password));
    if (!saved.ENCRYPTION_KEY && !options.encryptionKey &&
        (await tx.query("SELECT 1 FROM projects WHERE webhook_secret_enc IS NOT NULL OR provider_keys_enc IS NOT NULL LIMIT 1")).length) {
      fail("Existing encrypted projects require the original bootstrap file or ENCRYPTION_KEY");
    }
    const origins = options.runnerEnvironments === undefined ? undefined : runnerOrigins(options.runnerEnvironments);
    for (const seed of seeds) {
      const [row] = await tx.query("SELECT image_ref FROM environments WHERE slug=$1 AND enabled", [seed[1]!]);
      if (!row || !(origins ? Object.hasOwn(origins, seed[1]!) : stockImage({ imageRef: String(row.image_ref) }))) {
        fail("Environment unavailable");
      }
      const rows = await tx.query(`INSERT INTO projects(id, slug, name, default_profile, api_key_hash, api_key_prefix, webhook_secret_enc)
        VALUES ($1,$1,$1,$2,decode($3, 'hex'),$4,decode($5,'hex'))
        ON CONFLICT (slug) DO UPDATE SET default_profile = excluded.default_profile,
          revision = projects.revision + 1, updated_at = now()
        WHERE projects.api_key_hash = excluded.api_key_hash RETURNING id`, seed);
      if (!rows.length) fail("Existing project key differs. Use the original bootstrap file");
    }
    // Publish before commit so a filesystem error rolls back all database changes.
    // If commit fails, --force retries with exactly the same saved credentials.
    const file = join(stage, "bootstrap.env");
    await writeFile(file, serialize(env), { mode: 0o600, flag: "wx", flush: true, signal });
    if (options.force) await rename(file, options.out);
    else await link(file, options.out);
  } });
}, Effect.scoped);

if (import.meta.main) {
  await runCli(db => {
    if (process.argv.length === 3 && process.argv[2] === "--database-only") return bootstrapDatabase(db, process.env);
    const { values } = parseArgs({ options: {
      out: { type: "string", default: join(homedir(), ".config/agent-plane/bootstrap.env") },
      projects: { type: "string", multiple: true }, force: { type: "boolean" },
    } });
    return bootstrap(db, { ...values, encryptionKey: process.env.ENCRYPTION_KEY, password: process.env.PLANE_BACKEND_PASSWORD })
      .pipe(Effect.map(() => ["Bootstrap complete. Credentials saved to the private output file."]));
  });
}
