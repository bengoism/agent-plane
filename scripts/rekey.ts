import { parseArgs } from "node:util";
import { Effect } from "effect";
import { ProvisionError } from "../src/errors.ts";
import { encryptionKey, reencrypt } from "../src/storage/crypto.ts";
import type { MigrationDatabase } from "../src/storage/migrate.ts";
import { runCli } from "./migrate.ts";

export const rekey = Effect.fnUntraced(function*(database: MigrationDatabase, env: NodeJS.ProcessEnv, args: string[]) {
  const { values } = yield* Effect.try({
    try: () => parseArgs({ args, options: { "dry-run": { type: "boolean" } } }),
    catch: () => new ProvisionError({ message: "Usage: npm run db:rekey [-- --dry-run]" }),
  });
  // Without npm's "--" separator, npm consumes --dry-run as its own option.
  const dryRun = values["dry-run"] || env.npm_config_dry_run === "true";
  const ring = yield* encryptionKey(env.ENCRYPTION_KEY ?? "").pipe(
    Effect.mapError(() => new ProvisionError({ message: "Invalid ENCRYPTION_KEY" })));
  if (!ring.primary) return yield* new ProvisionError({ message: "Set a named primary in ENCRYPTION_KEY" });
  let cursor: string | undefined;
  let projects = 0, fields = 0, changed = 0;
  while (true) {
    const next = yield* Effect.tryPromise({
      try: signal => database(async tx => {
        await tx.exec("SET LOCAL ROLE agent_plane_admin; SET LOCAL lock_timeout = '5s'");
        const [row] = await tx.query(`SELECT id, provider_keys_enc, webhook_secret_enc FROM public.projects
          ${cursor === undefined ? "" : "WHERE id > $1"} ORDER BY id LIMIT 1 ${dryRun ? "" : "FOR UPDATE"}`,
          cursor === undefined ? [] : [cursor]);
        if (!row) return;
        const id = String(row.id);
        const rotate = async (field: "provider_keys" | "webhook_secret") => {
          const value = row[field + "_enc"];
          if (value === null) return null;
          if (!(value instanceof Uint8Array)) throw new Error();
          fields++;
          const replacement = await reencrypt(ring, id, field, value);
          if (!replacement) return null;
          changed++;
          return replacement.toString("hex");
        };
        const providers = await rotate("provider_keys");
        const webhook = await rotate("webhook_secret");
        // Project saves replace both fields. Fence stale saves without changing
        // the settings timestamp or touching runs and in-memory continuations.
        if (!dryRun && (providers || webhook)) {
          const updated = await tx.query(`UPDATE public.projects SET
            provider_keys_enc=coalesce(decode($2,'hex'),provider_keys_enc),
            webhook_secret_enc=coalesce(decode($3,'hex'),webhook_secret_enc),
            revision=revision+1 WHERE id=$1 RETURNING id`, [id, providers, webhook]);
          if (!updated.length) throw new Error();
        }
        return id;
      }, signal),
      catch: () => new ProvisionError({ message: "Rekey failed. Check database access and ENCRYPTION_KEY" }),
    });
    if (next === undefined) break;
    cursor = next;
    projects++;
  }
  return [`Projects scanned: ${projects}. Fields scanned: ${fields}. ${dryRun ? "Would re-encrypt" : "Re-encrypted"}: ${changed}. Already current: ${fields - changed}.`];
});

if (import.meta.main) {
  await runCli(db => rekey(db, process.env, process.argv.slice(2)), "DATABASE_URL");
}
