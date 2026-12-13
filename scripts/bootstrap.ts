import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Effect, Schema as S } from "effect";
import { ProvisionError } from "../src/errors.ts";
import { hash } from "../src/server/config.ts";
import { migrate, type MigrationDatabase } from "../src/storage/migrate.ts";
import { runCli } from "./migrate.ts";

interface Options {
  out: string;
  force?: boolean;
  projects?: string[];
  password?: string;
}

const secret = () => randomBytes(32).toString("hex");
const fail = (message: string): never => { throw new ProvisionError({ message }); };
const projectSettings = S.Record(S.String, S.Struct({
  mcpUrls: S.Array(S.String), webhookSecret: S.String,
  agentId: S.optionalKey(S.String), environmentId: S.optionalKey(S.String),
}));

function profiles(args = ["bengt,zaga"]) {
  const result = new Map<string, string>();
  for (const spec of args.flatMap(a => a.split(","))) {
    const [slug, profile] = spec.split(":");
    const preset = slug === "bengt" ? "studio-heavy" : slug === "zaga" ? "light-mcp" : undefined;
    if (!slug || !/^[a-z][a-z0-9-]{0,79}(?::(?:studio-heavy|light-mcp))?$/.test(spec)
      || (!preset && !profile) || (preset && profile && preset !== profile) || result.has(slug)) {
      fail("Use --projects bengt,zaga or --projects slug:light-mcp (one entry per slug)");
    }
    result.set(slug!, (preset ?? profile)!);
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
  if (!env.ADMIN_TOKEN || !env.RUNNER_SECRET || !env.PLANE_BACKEND_PASSWORD || !env.PROJECT_SETTINGS) {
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

export const bootstrap = Effect.fnUntraced(function*(database: MigrationDatabase, options: Options) {
  const dir = dirname(options.out);
  const stage = yield* Effect.acquireRelease(Effect.tryPromise({
    try: async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return mkdtemp(join(dir, ".bootstrap-"));
    },
    catch: () => new ProvisionError({ message: "Cannot prepare bootstrap output" }),
  }), path => Effect.promise(() => rm(path, { recursive: true, force: true })));

  return yield* migrate(database, { bootstrap: async (tx, signal) => {
    const projects = profiles(options.projects);
    const saved = await previous(options, signal);
    const password = options.password ?? saved.PLANE_BACKEND_PASSWORD ?? secret();
    if (!/^[ -~]+$/.test(password)) fail("Expected a nonempty printable ASCII backend password");
    const env: Record<string, string> = {
      ...saved, ADMIN_TOKEN: saved.ADMIN_TOKEN ?? secret(), RUNNER_SECRET: saved.RUNNER_SECRET ?? secret(),
      PLANE_BACKEND_PASSWORD: password,
    };
    const settings = { ...S.decodeUnknownSync(projectSettings)(JSON.parse(saved.PROJECT_SETTINGS ?? "{}")) };
    const roles = await tx.query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
      FROM pg_roles WHERE rolname='plane_backend'`);
    if (roles[0] && Object.values(roles[0]).some(Boolean)) fail("Refusing to reuse a privileged backend role");
    if (roles.length && !saved.PLANE_BACKEND_PASSWORD && !options.password) {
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
    for (const [slug, profile] of projects) {
      const prefix = slug.toUpperCase().replaceAll("-", "_");
      const key = env[prefix + "_API_KEY"] ??= "ap_proj_" + secret();
      const webhookSecret = env[prefix + "_WEBHOOK_SECRET"] ??= "whsec_" + randomBytes(32).toString("base64");
      settings[slug] = { ...(Object.hasOwn(settings, slug) ? settings[slug]! : { mcpUrls: [] }), webhookSecret };
      const rows = await tx.query(`INSERT INTO projects(id, slug, name, default_profile, api_key_hash)
        VALUES ($1,$1,$1,$2,decode($3, 'hex'))
        ON CONFLICT (slug) DO UPDATE SET default_profile = excluded.default_profile
        WHERE projects.api_key_hash = excluded.api_key_hash RETURNING id`, [slug, profile, hash(key).toString("hex")]);
      if (!rows.length) fail("Existing project key differs. Use the original bootstrap file");
    }
    env.PROJECT_SETTINGS = JSON.stringify(settings);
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
    const { values } = parseArgs({ options: {
      out: { type: "string", default: join(homedir(), ".config/agent-plane/bootstrap.env") },
      projects: { type: "string", multiple: true }, force: { type: "boolean" },
    } });
    return bootstrap(db, { ...values, password: process.env.PLANE_BACKEND_PASSWORD })
      .pipe(Effect.map(() => ["Bootstrap complete. Credentials saved to the private output file."]));
  });
}
