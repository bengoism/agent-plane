import { chmod, constants, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, type Scope } from "effect";
import { HarnessError } from "../errors.ts";
import { caEnvironment } from "./ca-bundle.ts";

// Tools can leave read-only directory trees. Pin each directory before changing
// permissions, never following workspace symlinks. Linux O_PATH also opens mode 000.
const linuxPathOnly = 0o10000000;
const restoreAccess = Effect.fnUntraced(function*(path: string): Effect.fn.Return<void, HarnessError, Scope.Scope> {
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | (process.platform === "linux" ? linuxPathOnly : 0);
  const dir = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(path, flags), catch: () => new HarnessError() }),
    handle => Effect.promise(() => handle.close()),
  );
  const pinned = process.platform === "linux" ? "/proc/self/fd/" + dir.fd : "/dev/fd/" + dir.fd;
  const entries = yield* Effect.tryPromise({
    try: async () => {
      await chmod(pinned, 0o700);
      return readdir(pinned, { withFileTypes: true });
    },
    catch: () => new HarnessError(),
  });
  for (const entry of entries) {
    if (entry.isDirectory()) yield* Effect.scoped(restoreAccess(join(pinned, entry.name)));
  }
});

const cleanup = (path: string) => {
  const remove = Effect.tryPromise(() => rm(path, { recursive: true, force: true, maxRetries: 3 }));
  return remove.pipe(Effect.catch(error => {
    if ((error.cause as NodeJS.ErrnoException).code !== "EACCES") return Effect.die(error);
    return Effect.scoped(restoreAccess(path)).pipe(Effect.andThen(remove), Effect.orDie);
  }));
};

// mkdtemp creates private (0700) directories. Register each before the next allocation.
const temporary = (prefix: string) => Effect.acquireRelease(
  Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), prefix)), catch: () => new HarnessError() }),
  cleanup,
);

export const turnDirectories = Effect.fnUntraced(function*(allowShell: boolean) {
  const home = yield* temporary("agent-plane-");
  const cwd = allowShell ? yield* temporary("agent-work-") : home;
  const tmp = yield* temporary("agent-tmp-");
  const env: NodeJS.ProcessEnv = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  if (allowShell) {
    for (const key of ["CHROMIUM_PATH", "NODE_PATH", "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "EMF_PLUS_DISABLE", "YUNET_MODEL_PATH"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  const ca = yield* caEnvironment(home, process.env.NODE_EXTRA_CA_CERTS);
  return { home, cwd, env: { ...env, ...ca } };
});
