import { checkAssets } from "./ui-assets.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { unstable_dev } from "wrangler";

test("workerd validates request options and runner container lifecycle", { timeout: 30_000 }, async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const worker = yield* Effect.acquireRelease(
      Effect.tryPromise(() => unstable_dev("test/workerd/requests.ts", {
        config: "test/workerd/wrangler.jsonc", local: true, persist: false,
        experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
      })),
      worker => Effect.promise(() => worker.stop()),
    );
    yield* Effect.tryPromise(() => checkAssets(async (path, authorization) => {
      const response = await worker.fetch(path, { headers: authorization ? { authorization } : {} });
      return new Response(await response.text(), { status: response.status, headers: Object.fromEntries(response.headers) });
    }, "inspector"));
    const run = (end: string, budget = 300_000) => Effect.tryPromise(async () =>
      (await worker.fetch(`/?end=${end}&budget=${budget}`)).json());
    const closed = { status: 200, inactivity: 360_000, destroyed: 1, waits: 1, cancelled: false, outcome: "done" };
    assert.deepEqual(yield* run("trace"), { truncated: true });
    assert.deepEqual(yield* run("openai"), { calls: ["POST", "DELETE"], outcome: "completed", output: 3 });
    assert.deepEqual(yield* run("google"), { calls: ["POST", "DELETE", "DELETE"], outcome: "completed", output: 3 });
    assert.deepEqual(yield* run("eof"), closed);
    assert.deepEqual(yield* run("error", 5_000), { ...closed, inactivity: 120_000, outcome: "error" });
    assert.deepEqual(yield* run("cancel", 86_400_000), { ...closed, inactivity: 21_600_000, cancelled: true });
    const immediate = { inactivity: 360_000, destroyed: 1, waits: 1, cancelled: false };
    assert.deepEqual(yield* run("rejected"), { ...immediate, status: 400 });
    assert.deepEqual(yield* run("empty"), { ...immediate, status: 204 });
    assert.deepEqual(yield* run("webhook"), { status: 204, inactivity: 30_000, destroyed: 0, waits: 0, cancelled: false });
    const result = yield* Effect.tryPromise(async () => (await worker.fetch()).json());
    assert.deepEqual(result, { address: "2606:4700:4700::1111", archived: true });
  })));
});
