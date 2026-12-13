import { timingSafeEqual, createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { Effect, Fiber, Layer, ManagedRuntime } from "effect";
import { decode, RunContract } from "../contracts/index.ts";
import { PayloadTooLargeError, ValidationError } from "../errors.ts";
import { runHarness } from "./harness.ts";
import { registry, type HarnessRegistry } from "./registry.ts";
import { redact } from "./redact.ts";

const digest = (s: string) => createHash("sha256").update(s).digest();

export function createContainerServer(secret: string, adapters: HarnessRegistry = registry) {
  if (!secret) throw new Error("Missing runner credential");
  const expected = digest("Bearer " + secret);
  const runtime = ManagedRuntime.make(Layer.empty);
  const active = new Map<string, Fiber.Fiber<void>>();
  const receiving = new Set<Set<string>>();
  const stop = (fiber: Fiber.Fiber<void>) => runtime.runPromise(Fiber.interrupt(fiber));
  let closing = false;
  const server = createServer(async (req, res) => {
    res.on("error", () => res.destroy());
    if (req.method === "GET" && req.url === "/healthz") return res.writeHead(200).end("ok");
    if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) return res.writeHead(401).end();
    if (req.method !== "POST" || closing) return res.writeHead(404).end();
    const id = req.url?.match(/^\/internal\/runs\/([\w-]+)\/cancel$/)?.[1];
    if (id) {
      for (const cancelled of receiving) cancelled.add(id);
      const fiber = active.get(id);
      if (fiber) await stop(fiber);
      return res.writeHead(204).end();
    }
    if (req.url !== "/internal/runs") return res.writeHead(404).end();
    const cancelled = new Set<string>();
    receiving.add(cancelled);
    const input = await runtime.runPromiseExit(Effect.tryPromise({
      try: async () => {
        let data = "";
        for await (const chunk of req.setEncoding("utf8")) {
          data += chunk;
          if (data.length > 8_000_000) throw new PayloadTooLargeError();
        }
        return JSON.parse(data) as unknown;
      },
      catch: () => new ValidationError({ message: "Invalid JSON" }),
    }).pipe(Effect.flatMap(value => decode(RunContract, value))));
    receiving.delete(cancelled);
    if (input._tag === "Failure" || input.value.harness === "anthropic-managed") return res.writeHead(400).end();
    const config = input.value;
    const { runId } = config;
    if (cancelled.has(runId) || active.has(runId) || closing || res.destroyed) return res.writeHead(409).end();
    const layer = adapters[input.value.harness];
    const apiKey = req.headers["x-provider-api-key"];
    if (Array.isArray(apiKey)) return res.writeHead(400).end();
    const secrets = [secret, apiKey ?? "", process.env.CODEX_API_KEY ?? "", process.env.ANTHROPIC_API_KEY ?? "",
      ...config.mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])];
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.flushHeaders();
    const write = (value: unknown) => {
      if (res.destroyed) return;
      if (res.writableLength > 8_000_000) { res.destroy(); return; }
      res.write(JSON.stringify(value) + "\n");
    };
    const fiber = runtime.runFork(runHarness({ config, secrets, apiKey,
      trace: raw => write({ trace: redact(raw, secrets) }),
    }, write).pipe(Effect.provide(layer), Effect.asVoid, Effect.catchCause(() => Effect.void)));
    active.set(runId, fiber);
    res.once("close", () => { if (!res.writableFinished) runtime.runFork(Fiber.interrupt(fiber)); });
    await runtime.runPromise(Fiber.await(fiber));
    active.delete(runId);
    res.end();
  });
  const shutdown = Effect.gen(function*() {
    closing = true;
    yield* Effect.forEach([...active.values()], Fiber.interrupt, { concurrency: "unbounded" });
    yield* Effect.callback<void>(resume => {
      server.close(() => resume(Effect.void));
      server.closeAllConnections();
    });
  }).pipe(Effect.ensuring(runtime.disposeEffect));
  return { server, close: () => Effect.runPromise(shutdown) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createContainerServer(process.env.RUNNER_SECRET ?? "");
  app.server.listen(8080, "0.0.0.0");
  process.once("SIGTERM", app.close);
  process.once("SIGINT", app.close);
}
