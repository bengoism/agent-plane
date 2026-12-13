# agent-plane

TypeScript monorepo/service for harness-agnostic managed agent runs.
- Keep dependencies minimal and types strict (`tsc --noEmit`).
- Never commit secrets, API keys, `.env*`, or customer payloads/images.
- Keep the repository ready for open source. Use generic examples and exclude private app and customer names from code, tests, docs, commits and PR descriptions.
- Run typecheck + tests before opening a PR; include a concise `show-me`-style PR description.

## Effect v4 conventions

- Keep `effect@^4.2.1`, `postgres` (Hyperdrive) and the Node-only Claude Agent SDK
  as the only runtime dependencies. Keep SDK and subprocess imports out of the Worker.
  Check the installed
  `node_modules/effect/dist/*.d.ts` before using unfamiliar APIs.
- Compose workflows with `Effect.gen` and `yield*`. Use `Effect.fnUntraced`
  for reusable generator functions. Keep pure calculations synchronous.
- Declare services with `Context.Service`. Inject implementations via
  `Layer.succeed`, `Layer.effect` or `Layer.effectContext`. Supply test layers
  at the same boundary as production layers.
- Keep `Effect.runPromise` and `ManagedRuntime` at entry points. Bridge Node
  callbacks with `Effect.callback` and fallible I/O with `Effect.tryPromise`.
  Pass cancellation signals through. Avoid raw `new Promise` and loose timers.
- Use `Effect.acquireRelease` in a `Scope` for every owned resource.
  Register cleanup before fallible setup. Revoke MCP before TERM/KILL,
  keep OTLP open through process exit, then delete the temporary home.
- Use child fibers or a scoped `FiberSet`. Interrupt the worker, await its
  finalizers and persist terminal events before releasing storage.
- Use `Effect.sleep`, `Effect.timeout` and bounded `Schedule` retries.
  Keep webhook delivery IDs stable and pin the validated destination.
- Define expected failures with `Data.TaggedError` in `src/errors.ts`.
  Map public errors only in HTTP. Never expose raw causes or schema input.
- Use `effect/Schema` for wire data. Decode public input with the strict
  contracts helper. Allow unknown provider fields. Do not add Zod.
- Preserve Node 22.18+ native strip-types support. Use `.ts` imports,
  type-only imports and erasable syntax, without enums or parameter properties.
