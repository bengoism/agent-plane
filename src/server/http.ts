import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Cause, Effect, Layer, ManagedRuntime, Option, Schema as S } from "effect";
import { decode, label } from "../contracts/index.ts";
import { AuthError, ForbiddenError, NotFoundError, ValidationError, StorageError, PayloadTooLargeError,
  ContentTypeError, type ConflictError, type UnavailableError, type WebhookSsrfError,
  type WebhookDeliveryError, type McpProxyError, type HarnessError } from "../errors.ts";
import { statuses, type Run, ControlPlaneStore, TraceBlobStore } from "../storage/index.ts";
import { authenticate, hash, message, type Options } from "./config.ts";
import { ControlPlane, recover } from "./control-plane.ts";
import { WebhookDispatcher } from "./webhooks.ts";

const filters = S.Struct({
  project: S.optionalKey(label), status: S.optionalKey(S.Literals(statuses)),
  harness: S.optionalKey(S.Literals(["codex", "anthropic-managed"])),
  evalGroupId: S.optionalKey(label), limit: S.optionalKey(S.String.check(S.isPattern(/^[1-9]\d{0,2}$/))),
});

const body = Effect.fnUntraced(function*(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") return yield* new ContentTypeError();
  return yield* Effect.tryPromise({
    try: async () => {
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) {
        raw += chunk;
        if (raw.length > 512_000) throw new PayloadTooLargeError();
      }
      return JSON.parse(raw) as unknown;
    },
    catch: error => error instanceof PayloadTooLargeError ? error : new ValidationError({ message: "Invalid JSON" }),
  });
});

type HttpError = AuthError | ForbiddenError | NotFoundError | ValidationError | StorageError | PayloadTooLargeError
  | ContentTypeError | ConflictError | UnavailableError | WebhookSsrfError | WebhookDeliveryError | McpProxyError | HarnessError;

function respondError(res: ServerResponse, cause: Cause.Cause<HttpError>) {
  if (res.headersSent || res.destroyed) return res.destroy();
  const fail = (status: number, error: string) => json(res, status, { error });
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  switch (error?._tag) {
    case "AuthError": return fail(401, "Unauthorized");
    case "ForbiddenError": return fail(403, "Forbidden");
    case "NotFoundError": return fail(404, "Not found");
    case "ValidationError": return fail(400, error.message);
    case "WebhookSsrfError": return fail(400, "Invalid webhook destination");
    case "ConflictError": return fail(409, error.message);
    case "PayloadTooLargeError": return fail(413, "Request too large");
    case "ContentTypeError": return fail(415, "Expected JSON");
    case "UnavailableError": return fail(503, error.message);
    case "HarnessError":
    case "WebhookDeliveryError":
    case "McpProxyError": return fail(502, "Bad gateway");
    default: return fail(500, "Internal error");
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

function view(run: Run) {
  const { traceBlobKey, ...fields } = run;
  const durationMs = run.durationMs + (run.status === "running" ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0);
  const nanos = run.usage.costUsdNanos;
  return { ...fields, durationMs, costUsd: Math.floor(nanos / 1e9) + "." + String(nanos % 1e9).padStart(9, "0") };
}

// Always read the durable cursor, including while live. No replay/subscribe gap.
const stream = Effect.fnUntraced(function*(res: ServerResponse, run: Run, last: string) {
  const store = yield* ControlPlaneStore;
  const plane = yield* ControlPlane;
  let seq = Number(last);
  if (!/^\d+$/.test(last) || !Number.isSafeInteger(seq) || seq > run.lastSeq) {
    return yield* new ValidationError({ message: "Invalid event cursor" });
  }
  const drain = Effect.tryPromise({ try: signal => once(res, "drain", { signal }), catch: () => new StorageError() });
  res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
  res.flushHeaders();
  let idle = 0;
  while (!res.destroyed) {
    const events = yield* store.events(run.id, seq);
    for (const event of events) {
      if (res.destroyed) return;
      seq = event.seq;
      if (!res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`)) yield* drain;
    }
    if (events.length) { idle = 0; continue; }
    const current = yield* store.get(run.id, run.project);
    if (!current || (current.status !== "running" && seq >= current.lastSeq)) return res.end();
    if (current.status === "running" && !plane.active(run.id)) return res.end();
    if (++idle % 100 === 0 && !res.write(": keepalive\n\n")) yield* drain;
    yield* Effect.sleep(120);
  }
});

function inspector(req: IncomingMessage, options: Options) {
  const auth = req.headers.authorization ?? "";
  if (options.adminToken) {
    const token = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().replace(/^admin:/, "")
      : auth.startsWith("Bearer ") ? auth.slice(7) : "";
    return timingSafeEqual(hash(token), hash(options.adminToken));
  }
  const host = req.headers.host;
  return options.localInspector && !auth && req.socket.remoteAddress === "127.0.0.1" &&
    (host === "127.0.0.1:" + req.socket.localPort || host === "localhost:" + req.socket.localPort);
}

export async function createControlServer(options: Options,
  storage: Layer.Layer<ControlPlaneStore | TraceBlobStore, StorageError>) {
  const { projects } = options;
  if (new Set(projects.map(p => p.apiKeyHash.toString("hex"))).size !== projects.length ||
      new Set(projects.map(p => p.slug)).size !== projects.length ||
      projects.some(p => !S.is(label)(p.slug) || p.apiKeyHash.length !== 32 ||
        (options.adminToken && timingSafeEqual(hash(options.adminToken), p.apiKeyHash)))) {
    throw new Error("Invalid project configuration");
  }
  const runtime = ManagedRuntime.make(ControlPlane.layer(options).pipe(
    Layer.provide(WebhookDispatcher.layer), Layer.provideMerge(storage)));
  try {
    await runtime.runPromise(recover(projects));
  } catch (error) {
    await runtime.dispose();
    throw error;
  }

  const handle = Effect.fnUntraced(function*(req: IncomingMessage, res: ServerResponse) {
    const plane = yield* ControlPlane;
    const store = yield* ControlPlaneStore;
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (get && pathname === "/healthz") return json(res, 200, { ok: true });
    const ui = pathname === "/ui" || pathname.startsWith("/ui/");
    const admin = ui || pathname.startsWith("/v1/admin/");
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const project = admin ? undefined : authenticate(token, projects);
    if (admin) {
      if (!inspector(req, options)) {
        if (ui) res.setHeader("www-authenticate", 'Basic realm="Inspector"');
        return yield* new AuthError();
      }
      if ((req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) ||
          (req.headers.origin && !["http://" + req.headers.host, "https://" + req.headers.host].includes(req.headers.origin)) ||
          (post && req.headers["x-inspector"] !== "1" && !auth.startsWith("Bearer "))) {
        return yield* new ForbiddenError();
      }
    } else if (!project) return yield* new AuthError();

    if (get && ui) {
      const file = pathname === "/ui/app.js" ? "app.js" : pathname === "/ui/style.css" ? "style.css" :
        /^\/ui\/?$|^\/ui\/(runs|evals)\/[\w-]+$/.test(pathname) ? "index.html" : null;
      if (!file) return yield* new NotFoundError();
      const content = yield* Effect.tryPromise({
        try: () => readFile(new URL("../ui/" + file, import.meta.url)), catch: () => new StorageError(),
      });
      const mime = file === "app.js" ? "text/javascript" : file === "style.css" ? "text/css" : "text/html";
      return res.writeHead(200, { "content-type": mime + "; charset=utf-8" }).end(content);
    }

    const path = admin ? pathname.replace("/v1/admin/", "/v1/") : pathname;
    if (post && path === "/v1/runs" && project) {
      const runId = yield* plane.start(project, token, yield* body(req));
      return json(res, 202, { runId, status: "running" });
    }
    if (get && path === "/v1/runs") {
      const query = yield* decode(filters, Object.fromEntries(searchParams));
      if (project && query.project) return yield* new ValidationError({ message: "Invalid filter" });
      const runs = yield* store.list({ ...query, project: project?.slug ?? query.project, limit: Number(query.limit ?? 100) });
      return json(res, 200, { projects: admin ? projects.map(p => p.slug) : undefined, runs: runs.map(view) });
    }
    const group = path.match(/^\/v1\/evals\/([\w-]{1,80})$/)?.[1];
    if (get && group) {
      const runs = yield* store.list({ project: project?.slug, evalGroupId: group });
      return json(res, 200, { evalGroupId: group, runs: runs.map(view) });
    }
    const match = path.match(/^\/v1\/runs\/([\w-]+)(?:\/(events|trace|messages|cancel))?$/);
    if (match) {
      const run = yield* store.get(match[1]!, project?.slug);
      if (!run) return yield* new NotFoundError();
      const action = match[2];
      if (get && !action) return json(res, 200, view(run));
      if (get && action === "events") return yield* stream(res, run, String(req.headers["last-event-id"] ?? "0"));
      if (get && action === "trace") {
        const data = yield* plane.trace(run);
        return res.writeHead(200, { "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="raw.ndjson.gz"' }).end(data);
      }
      if (post && action === "messages" && project) {
        yield* plane.message(run.id, (yield* decode(message, yield* body(req))).text);
        return json(res, 202, { runId: run.id, status: "running" });
      }
      if (post && action === "cancel") {
        yield* plane.cancel(run.id);
        return json(res, 202, { runId: run.id });
      }
    }
    return yield* new NotFoundError();
  });

  const server = createServer((req, res) => {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once("close", disconnect);
    runtime.runFork(handle(req, res).pipe(
      Effect.catchCause(cause => Effect.sync(() => respondError(res, cause))),
      Effect.ensuring(Effect.sync(() => res.off("close", disconnect))),
    ), { signal: controller.signal });
  });

  const shutdown = Effect.callback<void>(resume => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  }).pipe(Effect.ensuring(runtime.disposeEffect));
  return { server, close: () => Effect.runPromise(shutdown) };
}
