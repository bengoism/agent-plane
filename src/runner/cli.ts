import { Effect } from "effect";
import { runHarness } from "./harness.ts";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { decode, isHostedHarness, RunContract } from "../contracts/index.ts";
import { registry } from "./registry.ts";
import { HarnessError } from "../errors.ts";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  const summary = await Effect.runPromise(Effect.gen(function*() {
    const config = yield* decode(RunContract, JSON.parse(readFileSync(0, "utf8")));
    if (isHostedHarness(config.harness)) return yield* new HarnessError();
    const fd = yield* Effect.acquireRelease(Effect.sync(() => openSync("events.ndjson", "wx", 0o600)),
      fd => Effect.sync(() => closeSync(fd)));
    return yield* runHarness({ config, signal: controller.signal },
      event => { writeSync(fd, JSON.stringify(event) + "\n"); }).pipe(Effect.provide(registry[config.harness]));
  }).pipe(Effect.scoped));
  console.log(JSON.stringify(summary));
  if (summary.outcome !== "completed") process.exitCode = 1;
} catch {
  console.error("Could not run. Check the stdin JSON spec, provider credentials and output path (events.ndjson must be new).");
  process.exitCode = 1;
}
