import { once } from "node:events";
import type { Server } from "node:http";
import { Effect } from "effect";

// Register close before binding so even partial startup gets a finalizer.
export const listen = <E>(server: Server, error: E, revoke?: () => void) => Effect.gen(function*() {
  yield* Effect.acquireRelease(Effect.succeed(server), server => Effect.callback<void>(resume => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
    revoke?.();
  }));
  return yield* Effect.uninterruptible(Effect.tryPromise({
    try: async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw error;
      return "127.0.0.1:" + address.port;
    },
    catch: () => error,
  }));
});
