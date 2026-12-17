import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Effect } from "effect";
import { ProvisionError } from "../errors.ts";

export interface MigrationTx {
  query(sql: string, params?: (string | null)[]): Promise<Record<string, unknown>[]>;
  exec(sql: string): Promise<void>;
}
export type MigrationDatabase = <A>(work: (tx: MigrationTx) => Promise<A>, signal: AbortSignal) => Promise<A>;

const directory = fileURLToPath(new URL("../../migrations/", import.meta.url));

async function files(dir: string, signal: AbortSignal) {
  const result = [];
  for (const filename of (await readdir(dir)).filter(f => f.endsWith(".sql")).sort()) {
    const bytes = await readFile(join(dir, filename), { signal });
    const checksum = createHash("sha256").update(bytes).digest("hex");
    // 0001 and 0002 are also standalone psql scripts. Keep the original bytes
    // for checksums but let the runner own the transaction, including the ledger.
    const sql = bytes.toString("utf8").trim();
    const body = /^BEGIN;\s*([\s\S]*)\s*COMMIT;$/i.exec(sql)?.[1] ?? sql;
    result.push({ filename, checksum, body });
  }
  return result;
}

export const migrate = Effect.fnUntraced(function*(database: MigrationDatabase, options: {
  dir?: string;
  status?: boolean;
  bootstrap?: (tx: MigrationTx, signal: AbortSignal) => Promise<void>;
} = {}) {
  const migrations = yield* Effect.tryPromise({
    try: signal => files(options.dir ?? directory, signal),
    catch: () => new ProvisionError({ message: "Cannot read migrations" }),
  });
  return yield* Effect.tryPromise({
    try: signal => database(async tx => {
      // Transaction-scoped advisory lock releases on rollback and commit, even via a pooler.
      await tx.query("SELECT pg_advisory_xact_lock(714326, 1)");
      await tx.exec("SET LOCAL search_path = public, pg_temp");
      if (!options.status) {
        await tx.exec(`CREATE TABLE IF NOT EXISTS agent_plane_migrations (
          filename text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
        );
        ALTER TABLE agent_plane_migrations ENABLE ROW LEVEL SECURITY`);
      }
      const exists = await tx.query("SELECT to_regclass('public.agent_plane_migrations') IS NOT NULL AS present");
      const applied = new Set<string>();
      if (exists[0]?.present) {
        for (const row of await tx.query("SELECT filename, checksum FROM agent_plane_migrations")) {
          const file = migrations.find(m => m.filename === row.filename);
          if (!file) throw new ProvisionError({ message: "An applied migration is missing locally" });
          if (file.checksum !== row.checksum) {
            throw new ProvisionError({ message: `Checksum mismatch for ${file.filename}` });
          }
          applied.add(file.filename);
        }
      }
      const report = [];
      for (const { filename, checksum, body } of migrations) {
        if (applied.has(filename)) report.push(`applied ${filename}`);
        else if (options.status) report.push(`pending ${filename}`);
        else {
          try {
            // PostgreSQL forbids transaction control inside dynamic PL/pgSQL.
            // Even inline COMMITs cannot release the lock or split schema from ledger.
            await tx.query("SELECT set_config('agent_plane.migration', $1, true) IS NOT NULL", [body]);
            await tx.exec("DO $$ BEGIN EXECUTE current_setting('agent_plane.migration'); END $$");
            await tx.query("INSERT INTO agent_plane_migrations(filename, checksum) VALUES ($1,$2)", [filename, checksum]);
          } catch {
            throw new ProvisionError({ message: `Failed to apply ${filename}` });
          }
          report.push(`installed ${filename}`);
        }
      }
      if (!options.status) await options.bootstrap?.(tx, signal);
      return report;
    }, signal),
    catch: error => error instanceof ProvisionError ? error : new ProvisionError({ message: "Database operation failed" }),
  });
});
