import { Effect } from "effect";
import { runHarness } from "./harness.ts";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { decode, RunContract } from "../contracts/index.ts";
import { CodexHarnessAdapter } from "./codex-adapter.ts";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  const summary = await Effect.runPromise(Effect.gen(function*() {
    const config = yield* decode(RunContract, JSON.parse(readFileSync(0, "utf8")));
    const fd = yield* Effect.acquireRelease(Effect.sync(() => openSync("events.ndjson", "wx", 0o600)),
      fd => Effect.sync(() => closeSync(fd)));
    return yield* runHarness({ config, signal: controller.signal },
      event => { writeSync(fd, JSON.stringify(event) + "\n"); });
  }).pipe(Effect.scoped, Effect.provide(CodexHarnessAdapter.layer())));
  console.log(JSON.stringify(summary));
  if (summary.outcome !== "completed") process.exitCode = 1;
} catch {
  console.error("Could not run. Check the stdin JSON spec, Codex login and output path (events.ndjson must be new).");
  process.exitCode = 1;
}
