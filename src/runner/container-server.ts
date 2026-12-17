import { timingSafeEqual, createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { Effect, Fiber, Layer, ManagedRuntime, Schema as S } from "effect";
import { decode, isHostedHarness, RunContract } from "../contracts/index.ts";
import { PayloadTooLargeError, ValidationError } from "../errors.ts";
import { traceFrameBytes } from "../contracts/stream.ts";
import { publicAddress, sendPinned } from "../server/webhooks.ts";
import { AgyHarnessAdapter } from "./agy-adapter.ts";
import { CodexHarnessAdapter } from "./codex-adapter.ts";
import { runHarness } from "./harness.ts";
import { registry, type HarnessRegistry } from "./registry.ts";
import { redact } from "./redact.ts";

const digest = (s: string) => createHash("sha256").update(s).digest();

const notification = S.Struct({
  url: S.String, address: S.String.check(S.makeFilter(publicAddress)), body: S.String,
  headers: S.Struct({
    "webhook-id": S.String, "webhook-timestamp": S.String, "webhook-signature": S.String,
    "content-type": S.Literal("application/json"),
  }),
});

export const relay = Effect.fnUntraced(function*(input: unknown, send: typeof sendPinned = sendPinned) {
  const { url: raw, address, headers, body } = yield* decode(notification, input);
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    return yield* new ValidationError({ message: "Invalid request" });
  }
  yield* send({ url, address, host: url.hostname }, headers, body).pipe(Effect.timeout(3000));
});

// Standard containers block the nested user namespaces required by bubblewrap.
const containerRegistry = { ...registry, agy: AgyHarnessAdapter.layer("agy", false), codex: CodexHarnessAdapter.layer("codex", "danger-full-access") };

export function createContainerServer(secret: string, adapters: HarnessRegistry = containerRegistry, webhookOnly = false,
  allowShellEnabled = false) {
  if (!secret) throw new Error("Missing runner credential");
  const expected = digest("Bearer " + secret);
  const runtime = ManagedRuntime.make(Layer.empty);
  const active = new Map<string, { turn: string; fiber: Fiber.Fiber<void> }>();
  const receiving = new Set<{ turn: string; cancelled: Set<string> }>();
  // Separate HTTP connections can deliver a cancel before the launch headers.
  // Remember only recently cancelled, unique turns. Legacy instances are single-use.
  const early = new Set<string>();
  const stop = (fiber: Fiber.Fiber<void>) => runtime.runPromise(Fiber.interrupt(fiber));
  let closing = false;
  const server = createServer(async (req, res) => {
    res.on("error", () => res.destroy());
    if (req.method === "GET" && req.url === "/healthz") return res.writeHead(200).end("ok");
    if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) return res.writeHead(401).end();
    if (req.method !== "POST" || closing) return res.writeHead(404).end();
    const read = Effect.tryPromise({
      try: async () => {
        let data = "";
        for await (const chunk of req.setEncoding("utf8")) {
          data += chunk;
          if (data.length > (webhookOnly ? 16_384 : 8_000_000)) throw new PayloadTooLargeError();
        }
        return JSON.parse(data) as unknown;
      },
      catch: () => new ValidationError({ message: "Invalid JSON" }),
    });
    if (webhookOnly) {
      if (req.url !== "/internal/webhook") return res.writeHead(404).end();
      const ok = await runtime.runPromise(Effect.isSuccess(read.pipe(Effect.flatMap(value => relay(value)))));
      return res.writeHead(ok ? 204 : 502).end();
    }
    // Dedicated per-turn instances also accept the original headerless protocol.
    const turn = req.headers["x-runner-turn"] ?? "";
    if (typeof turn !== "string" || (turn && !/^[\w-]{1,80}$/.test(turn))) return res.writeHead(400).end();
    const id = req.url?.match(/^\/internal\/runs\/([\w-]+)\/cancel$/)?.[1];
    if (id) {
      for (const pending of receiving) if (pending.turn === turn) pending.cancelled.add(id);
      const running = active.get(id);
      if (running?.turn === turn) await stop(running.fiber);
      else if (turn) {
        early.add(turn + ":" + id);
        if (early.size > 4096) early.delete(early.values().next().value!);
      }
      return res.writeHead(204).end();
    }
    if (req.url !== "/internal/runs") return res.writeHead(404).end();
    const pending = { turn, cancelled: new Set<string>() };
    receiving.add(pending);
    const input = await runtime.runPromiseExit(read.pipe(Effect.flatMap(value => decode(RunContract, value))));
    receiving.delete(pending);
    if (input._tag === "Failure" || isHostedHarness(input.value.harness)) return res.writeHead(400).end();
    const config = input.value;
    if (config.allowShell && !allowShellEnabled) return res.writeHead(403).end();
    const { runId } = config;
    if (early.has(turn + ":" + runId) || pending.cancelled.has(runId) || active.has(runId) || closing || res.destroyed) {
      return res.writeHead(409).end();
    }
    const layer = adapters[input.value.harness];
    const apiKey = req.headers["x-provider-api-key"];
    if (Array.isArray(apiKey)) return res.writeHead(400).end();
    const secrets = [secret, apiKey ?? "", process.env.CODEX_API_KEY ?? "", process.env.ANTHROPIC_API_KEY ?? "",
      process.env.GEMINI_API_KEY ?? "", ...config.mcpServers.flatMap(s => [s.bearerToken, ...Object.values(s.headers ?? {})])];
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.flushHeaders();
    const write = (value: unknown) => {
      if (res.destroyed) return;
      if (res.writableLength > 8_000_000) { res.destroy(); return; }
      res.write(JSON.stringify(value) + "\n");
    };
    const fiber = runtime.runFork(runHarness({ config, secrets, apiKey,
      trace: raw => {
        // Drop oversized records before they enter the coordinator's NDJSON decoder.
        const trace = redact(raw, secrets);
        write({ trace: Buffer.byteLength(JSON.stringify(trace)) + 1 > traceFrameBytes ? { truncated: true } : trace });
      },
    }, write).pipe(Effect.provide(layer), Effect.asVoid, Effect.catchCause(() => Effect.void)));
    active.set(runId, { turn, fiber });
    res.once("close", () => { if (!res.writableFinished) runtime.runFork(Fiber.interrupt(fiber)); });
    await runtime.runPromise(Fiber.await(fiber));
    active.delete(runId);
    res.end();
  });
  const shutdown = Effect.gen(function*() {
    closing = true;
    yield* Effect.forEach([...active.values()], ({ fiber }) => Fiber.interrupt(fiber), { concurrency: "unbounded" });
    yield* Effect.callback<void>(resume => {
      server.close(() => resume(Effect.void));
      server.closeAllConnections();
    });
  }).pipe(Effect.ensuring(runtime.disposeEffect));
  return { server, close: () => Effect.runPromise(shutdown) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createContainerServer(process.env.RUNNER_SECRET ?? "", containerRegistry,
    process.env.WEBHOOK_ONLY === "1", process.env.RUNNER_ALLOW_SHELL === "1");
  app.server.listen(8080, "0.0.0.0");
  process.once("SIGTERM", app.close);
  process.once("SIGINT", app.close);
}
