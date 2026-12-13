import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { unstable_dev } from "wrangler";

test("workerd accepts webhook DNS and Managed Agents request options", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const worker = yield* Effect.acquireRelease(
      Effect.tryPromise(() => unstable_dev("test/workerd/requests.ts", {
        config: "test/workerd/wrangler.jsonc", local: true, persist: false,
        experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
      })),
      worker => Effect.promise(() => worker.stop()),
    );
    const result = yield* Effect.tryPromise(async () => (await worker.fetch()).json());
    assert.deepEqual(result, { address: "2606:4700:4700::1111", archived: true });
  })));
});
