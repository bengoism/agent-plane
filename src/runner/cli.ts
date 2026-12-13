import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { RunContract } from "../contracts/index.ts";
import { CodexHarnessAdapter } from "./codex-adapter.ts";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

try {
  const config = RunContract.parse(JSON.parse(readFileSync(0, "utf8")));
  const fd = openSync("events.ndjson", "wx", 0o600);
  try {
    const summary = await new CodexHarnessAdapter().run(
      { config, signal: controller.signal },
      event => { writeSync(fd, JSON.stringify(event) + "\n"); },
    );
    console.log(JSON.stringify(summary));
    if (summary.outcome !== "completed") process.exitCode = 1;
  } finally {
    closeSync(fd);
  }
} catch {
  console.error("Could not run. Check the stdin JSON spec, Codex login and output path (events.ndjson must be new).");
  process.exitCode = 1;
}
