import { Effect } from "effect";
import postgres from "postgres";
import { ProvisionError } from "../src/errors.ts";
import { migrate, type MigrationDatabase } from "../src/storage/migrate.ts";

type DatabaseEnv = "DATABASE_MIGRATOR_URL" | "DATABASE_URL";

const connect = Effect.fnUntraced(function*(name: DatabaseEnv) {
  const url = process.env[name];
  if (!url) return yield* new ProvisionError({ message: "Set " + name });
  const sql = yield* Effect.acquireRelease(
    Effect.try({
      try: () => postgres(url, { max: 1, connect_timeout: 15, onnotice() {} }),
      catch: () => new ProvisionError({ message: "Invalid " + name }),
    }),
    client => Effect.promise(() => client.end({ timeout: 1 })),
  );
  const database: MigrationDatabase = async (work, signal) => {
    const result = await sql.begin(async tx => ({
      value: await work({
        query: async (text, args = []) => await tx.unsafe(text, args).signal(signal),
        exec: async text => { await tx.unsafe(text).simple().signal(signal); },
      }),
    })).signal(signal);
    return result.value;
  };
  return database;
});

export async function runCli(command: (database: MigrationDatabase) => Effect.Effect<string[], ProvisionError>,
  name: DatabaseEnv = "DATABASE_MIGRATOR_URL") {
  try {
    const lines = await Effect.runPromise(Effect.scoped(Effect.flatMap(connect(name), command)));
    for (const line of lines) console.log(line);
  } catch (error) {
    // Drivers and argument parsers may attach URLs, SQL or values to errors.
    console.error(error instanceof ProvisionError ? error.message : "Provisioning failed");
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await runCli(db => migrate(db, { status: process.argv.includes("--status") }));
}
