import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Deferred, Effect } from "effect";
import { HarnessError } from "../errors.ts";

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Descendants can outlive the leader, even with no inherited stdio.
const terminate = Effect.fnUntraced(function*(pid: number) {
  if (!signalGroup(pid, "SIGTERM")) return;
  for (let i = 0; i < 10; i++) {
    yield* Effect.sleep(50);
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, "SIGKILL");
});

export const execute = Effect.fnUntraced(function*(
  executable: string, args: string[],
  { cwd, home, env }: { cwd: string; home: string; env: NodeJS.ProcessEnv }, prompt: string,
  revoke: Effect.Effect<void>, parse: (line: string) => void,
) {
  const exited = yield* Deferred.make<void, HarnessError>();
  const closed = yield* Deferred.make<void>();
  let failed = false;
  function fail() {
    failed = true;
    Deferred.doneUnsafe(exited, Effect.fail(new HarnessError()));
  }

  yield* Effect.scoped(Effect.gen(function*() {
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const child = spawn(executable, args, {
            cwd, detached: true,
            env: { ...env, PATH: process.env.PATH, HOME: home },
            stdio: ["pipe", "pipe", "ignore"],
          });
          child.on("error", fail);
          child.once("exit", code => {
            // Drain buffered diagnostics even when the CLI exits nonzero.
            Deferred.doneUnsafe(exited, code === 0 ? Effect.void : Effect.fail(new HarnessError()));
          });
          child.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
          child.stdin.on("error", fail);
          return child;
        },
        catch: () => new HarnessError(),
      }),
      child => Effect.gen(function*() {
        yield* revoke;
        if (child.pid) yield* terminate(child.pid);
        // Keep reading stdout and OTLP throughout TERM and drain buffered lines.
        // A descendant in another session can keep a pipe open indefinitely.
        yield* Deferred.await(closed).pipe(Effect.interruptible, Effect.timeout(2000), Effect.ignore);
        child.stdout.destroy();
        child.stdin.destroy();
      }),
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", fail);
    lines.on("line", line => {
      if (failed || !line.trim()) return;
      try { parse(line); } catch { fail(); }
    });
    child.stdin.end(prompt);
    yield* Deferred.await(exited);
  }));
  if (failed) return yield* new HarnessError();
});
