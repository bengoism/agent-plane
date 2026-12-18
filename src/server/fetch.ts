import { timingSafeEqual } from "node:crypto";
import { Cause, Effect, Layer, ManagedRuntime, Option, Schema as S } from "effect";
import { decode, label, RunContract } from "../contracts/index.ts";
import { AuthError, CapacityError, ForbiddenError, NotFoundError, ValidationError, StorageError, PayloadTooLargeError,
  ContentTypeError, type OpenAIPolicyError, type GooglePolicyError, type CryptoError, type MonthlyBudgetExceededError, type ProviderUnavailableError, type ConflictError, type UnavailableError, type WebhookSsrfError,
  type WebhookDeliveryError, type McpProxyError, type HarnessError } from "../errors.ts";
import { statuses, type Run, ControlPlaneStore, TraceBlobStore } from "../storage/index.ts";
import { capacity, hash, message, models, type Options } from "./config.ts";
import { ControlPlane, recover } from "./control-plane.ts";
import { environmentRequest } from "./environments.ts";
import { projectRequest } from "./projects.ts";
import { WebhookDispatcher } from "./dispatcher.ts";

const filters = S.Struct({
  project: S.optionalKey(label), status: S.optionalKey(S.Literals(statuses)),
  harness: S.optionalKey(RunContract.fields.harness),
  evalGroupId: S.optionalKey(label), limit: S.optionalKey(S.String.check(S.isPattern(/^[1-9]\d{0,2}$/))),
});

const body = Effect.fnUntraced(function*(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return yield* new ContentTypeError();
  return yield* Effect.tryPromise({
    try: async () => {
      if (!req.body) throw new Error();
      const reader = req.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let raw = "", size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if ((size += value.length) > 512_000) throw new PayloadTooLargeError();
          raw += decoder.decode(value, { stream: true });
        }
        return JSON.parse(raw + decoder.decode()) as unknown;
      } finally { reader.releaseLock(); }
    },
    catch: error => error instanceof PayloadTooLargeError ? error : new ValidationError({ message: "Invalid JSON" }),
  });
});

type HttpError = AuthError | CapacityError | ForbiddenError | NotFoundError | ValidationError | StorageError | PayloadTooLargeError
  | OpenAIPolicyError | GooglePolicyError | CryptoError | MonthlyBudgetExceededError | ProviderUnavailableError | ContentTypeError | ConflictError | UnavailableError | WebhookSsrfError | WebhookDeliveryError | McpProxyError | HarnessError;

function respondError(cause: Cause.Cause<HttpError>) {
  const fail = (status: number, error: string) => json(status, { error });
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  switch (error?._tag) {
    case "CapacityError": return fail(429, "Too many concurrent requests");
    case "AuthError": return fail(401, "Unauthorized");
    case "MonthlyBudgetExceededError": return fail(402, "Monthly budget exceeded");
    case "ProviderUnavailableError": return fail(422, "Missing provider credentials for this harness");
    case "ForbiddenError": return fail(403, "Forbidden");
    case "NotFoundError": return fail(404, "Not found");
    case "OpenAIPolicyError":
    case "GooglePolicyError": return fail(422, error.message);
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

function json(status: number, data: unknown) {
  return Response.json(data, { status });
}

function view(run: Run) {
  const { traceBlobKey, monthBaseNanos, ...fields } = run;
  const durationMs = run.durationMs + (run.status === "running" ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : 0);
  const nanos = run.usage.costUsdNanos;
  return { ...fields, durationMs, costUsd: Math.floor(nanos / 1e9) + "." + String(nanos % 1e9).padStart(9, "0") };
}

// Always read the durable cursor, including while live. No replay/subscribe gap.
const stream = Effect.fnUntraced(function*(run: Run, last: string, signal: AbortSignal,
  streams: Set<AbortController>, max: number) {
  const store = yield* ControlPlaneStore;
  const plane = yield* ControlPlane;
  let seq = Number(last);
  if (!/^\d+$/.test(last) || !Number.isSafeInteger(seq) || seq > run.lastSeq) {
    return yield* new ValidationError({ message: "Invalid event cursor" });
  }
  if (streams.size >= max) return yield* new CapacityError();
  const stop = new AbortController();
  const encoder = new TextEncoder();
  const read = Effect.gen(function*() {
    for (let idle = 0; idle < 100; idle++) {
      const events = yield* store.events(run.id, seq, run.project);
      if (events.length) {
        seq = events.at(-1)!.seq;
        return events.map(event => `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`).join("");
      }
      const current = yield* store.get(run.id, run.project);
      if (!current || (seq >= current.lastSeq && (current.status !== "running" || !plane.active(run.id)))) return;
      yield* Effect.sleep(120);
    }
    return ": keepalive\n\n";
  });
  const combined = AbortSignal.any([signal, stop.signal]);
  const data = new ReadableStream<Uint8Array>({
    start() {
      if (combined.aborted) return;
      streams.add(stop);
      combined.addEventListener("abort", () => streams.delete(stop), { once: true });
    },
    async pull(controller) {
      try {
        const chunk = await Effect.runPromise(read, { signal: combined });
        if (chunk) controller.enqueue(encoder.encode(chunk));
        else { controller.close(); stop.abort(); }
      } catch { controller.error(new StorageError()); stop.abort(); }
    },
    cancel() { stop.abort(); },
  });
  return new Response(data, { headers: { "content-type": "text/event-stream", "x-accel-buffering": "no" } });
});

function inspector(req: Request, options: Options, loopback: boolean) {
  const auth = req.headers.get("authorization") ?? "";
  if (options.adminToken) {
    const token = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().replace(/^admin:/, "")
      : auth.startsWith("Bearer ") ? auth.slice(7) : "";
    return timingSafeEqual(hash(token), hash(options.adminToken));
  }
  return options.localInspector && !auth && loopback;
}

const uiAssets = ["style.css", "app.js", "dom.js", "format.js", "model.js", "runs.js", "detail.js", "inspector.js", "projects.js", "trace.js"] as const;
export type AssetLoader = (name: "index.html" | typeof uiAssets[number]) => Promise<string>;

export async function createFetchHandler(options: Options,
  storage: Layer.Layer<ControlPlaneStore | TraceBlobStore, StorageError>,
  webhooks: Layer.Layer<WebhookDispatcher>, asset: AssetLoader) {
  const runtime = ManagedRuntime.make(ControlPlane.layer(options).pipe(
    Layer.provideMerge(webhooks), Layer.provideMerge(storage)));
  try {
    await runtime.runPromise(recover(options));
  } catch (error) {
    await runtime.dispose();
    throw error;
  }

  const streams = new Set<AbortController>();
  const limits = options.limits ?? capacity({});
  const handle = Effect.fnUntraced(function*(req: Request, headers: Headers, loopback: boolean) {
    const plane = yield* ControlPlane;
    const store = yield* ControlPlaneStore;
    headers.set("cache-control", "no-store");
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    headers.set("cross-origin-resource-policy", "same-origin");
    headers.set("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const { protocol, pathname, searchParams } = new URL(req.url);
    if (protocol === "https:") headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (get && pathname === "/healthz") return json(200, { ok: true });
    const ui = pathname === "/ui" || pathname.startsWith("/ui/");
    const catalog = pathname === "/v1/environments" || pathname.startsWith("/v1/environments/");
    const catalogAdmin = catalog && (!get || (!!options.adminToken && inspector(req, options, loopback)));
    const provisioning = catalogAdmin || pathname === "/v1/projects" || pathname.startsWith("/v1/projects/");
    const admin = provisioning || ui || pathname.startsWith("/v1/admin/");
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const project = admin || !token || (options.adminToken && timingSafeEqual(hash(token), hash(options.adminToken)))
      ? undefined : (yield* store.projects({ digest: hash(token) }))[0];
    if (admin) {
      if ((provisioning && !options.adminToken) || !inspector(req, options, loopback)) {
        if (ui || req.headers.get("x-inspector") === "1") headers.set("www-authenticate", 'Basic realm="Inspector"');
        return yield* new AuthError();
      }
      const site = req.headers.get("sec-fetch-site");
      const origin = req.headers.get("origin");
      if ((site && !["same-origin", "none"].includes(site)) ||
          (origin && origin !== new URL(req.url).origin) ||
          (!get && req.headers.get("x-inspector") !== "1" && !auth.startsWith("Bearer "))) {
        return yield* new ForbiddenError();
      }
    } else if (!project) return yield* new AuthError();

    if (catalog) {
      const input = post || req.method === "PATCH" ? yield* body(req) : undefined;
      return json(post ? 201 : 200, yield* environmentRequest(options, project?.slug, req.method, pathname, input));
    }
    if (provisioning) {
      const creating = post && pathname === "/v1/projects";
      const input = creating || req.method === "PATCH" ? yield* body(req) : undefined;
      return json(creating ? 201 : 200, yield* projectRequest(options, plane.saveProject, req.method, pathname, input));
    }
    if (get && ui) {
      const file = uiAssets.find(name => pathname === "/ui/" + name) ??
        (/^\/ui(?:\/projects)?\/?$|^\/ui\/(runs|evals)\/[\w-]+$/.test(pathname) ? "index.html" : null);
      if (!file) return yield* new NotFoundError();
      const content = yield* Effect.tryPromise({
        try: () => asset(file), catch: () => new StorageError(),
      });
      const mime = file.endsWith(".js") ? "application/javascript" : file === "style.css" ? "text/css" : "text/html";
      return new Response(content, { headers: { "content-type": mime + "; charset=utf-8" } });
    }

    const path = admin ? pathname.replace("/v1/admin/", "/v1/") : pathname;
    if (post && path === "/v1/runs" && project) {
      const runId = yield* plane.start(project, token, yield* body(req));
      return json(202, { runId, status: "running" });
    }
    if (get && path === "/v1/runs") {
      const query = yield* decode(filters, Object.fromEntries(searchParams));
      if (project && query.project) return yield* new ValidationError({ message: "Invalid filter" });
      const runs = yield* store.list({ ...query, project: project?.slug ?? query.project, limit: Number(query.limit ?? 100) });
      return json(200, { models: admin ? models : undefined, projects: admin ? (yield* store.projects()).map(p => p.slug) : undefined, runs: runs.map(view) });
    }
    const group = path.match(/^\/v1\/evals\/([\w-]{1,80})$/)?.[1];
    if (get && group) {
      const runs = yield* store.list({ project: project?.slug, evalGroupId: group });
      return json(200, { evalGroupId: group, runs: runs.map(view) });
    }
    const match = path.match(/^\/v1\/runs\/([\w-]+)(?:\/(events|trace|messages|cancel))?$/);
    if (match) {
      const run = yield* store.get(match[1]!, project?.slug);
      if (!run) return yield* new NotFoundError();
      const action = match[2];
      if (get && !action) return json(200, view(run));
      if (get && action === "events") return yield* stream(run, req.headers.get("last-event-id") ?? "0", req.signal, streams, limits.streams);
      if (get && action === "trace") {
        const data = yield* plane.trace(run);
        return new Response(Uint8Array.from(data), { headers: { "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="raw.ndjson.gz"' } });
      }
      if (post && action === "messages" && project) {
        yield* plane.message(project, token, run.id, (yield* decode(message, yield* body(req))).text);
        return json(202, { runId: run.id, status: "running" });
      }
      if (post && action === "cancel") {
        yield* plane.cancel(run.id);
        return json(202, { runId: run.id });
      }
    }
    return yield* new NotFoundError();
  });

  return {
    async fetch(req: Request, loopback = false) {
      const headers = new Headers();
      const response = await runtime.runPromise(handle(req, headers, loopback).pipe(
        Effect.catchCause(cause => Effect.succeed(respondError(cause))),
      ), { signal: req.signal });
      headers.forEach((value, key) => response.headers.set(key, value));
      return response;
    },
    idle: () => runtime.runPromise(ControlPlane.use(plane => plane.idle)),
    dispose: runtime.disposeEffect,
  };
}
