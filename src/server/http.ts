import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { statuses, type Run, type ControlPlaneStore } from "../storage/index.ts";
import { ApiError, authenticate, hash, label, message, type Options } from "./config.ts";
import { ControlPlane } from "./control-plane.ts";

const filters = z.strictObject({
  project: label.optional(), status: z.enum(statuses).optional(), harness: z.enum(["codex", "anthropic-managed"]).optional(),
  evalGroupId: label.optional(), limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).optional(),
});

async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new ApiError(415, "Expected JSON");
  let raw = "";
  for await (const chunk of req.setEncoding("utf8")) {
    raw += chunk;
    if (raw.length > 512_000) throw new ApiError(413, "Request too large");
  }
  try { return JSON.parse(raw) as unknown; }
  catch { throw new ApiError(400, "Invalid JSON"); }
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
async function stream(res: ServerResponse, store: ControlPlaneStore, run: Run, last: string, plane: ControlPlane) {
  let seq = Number(last);
  if (!/^\d+$/.test(last) || !Number.isSafeInteger(seq) || seq > run.lastSeq) {
    throw new ApiError(400, "Invalid event cursor");
  }
  const controller = new AbortController();
  const { signal } = controller;
  res.once("close", () => controller.abort());
  res.writeHead(200, { "content-type": "text/event-stream", "x-accel-buffering": "no" });
  res.flushHeaders();
  let idle = 0;
  while (!res.destroyed) {
    const events = await store.events(run.id, seq);
    for (const event of events) {
      if (res.destroyed) return;
      seq = event.seq;
      if (!res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`)) await once(res, "drain", { signal });
    }
    if (events.length) { idle = 0; continue; }
    const current = await store.get(run.id, run.project);
    if (!current || (current.status !== "running" && seq >= current.lastSeq)) return res.end();
    if (current.status === "running" && !plane.active(run.id)) return res.end();
    if (++idle % 100 === 0 && !res.write(": keepalive\n\n")) await once(res, "drain", { signal });
    await delay(120, undefined, { signal });
  }
}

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

export function createControlServer(options: Options) {
  const { projects, store } = options;
  if (new Set(projects.map(p => p.apiKeyHash.toString("hex"))).size !== projects.length ||
      new Set(projects.map(p => p.slug)).size !== projects.length ||
      projects.some(p => !label.safeParse(p.slug).success || p.apiKeyHash.length !== 32 ||
        (options.adminToken && timingSafeEqual(hash(options.adminToken), p.apiKeyHash)))) {
    throw new Error("Invalid project configuration");
  }
  const plane = new ControlPlane(options);

  async function handle(req: IncomingMessage, res: ServerResponse) {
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
        throw new ApiError(401, "Unauthorized");
      }
      if ((req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) ||
          (req.headers.origin && !["http://" + req.headers.host, "https://" + req.headers.host].includes(req.headers.origin)) ||
          (post && req.headers["x-inspector"] !== "1" && !auth.startsWith("Bearer "))) {
        throw new ApiError(403, "Forbidden");
      }
    } else if (!project) throw new ApiError(401, "Unauthorized");

    if (get && ui) {
      const file = pathname === "/ui/app.js" ? "app.js" : pathname === "/ui/style.css" ? "style.css" :
        /^\/ui\/?$|^\/ui\/(runs|evals)\/[\w-]+$/.test(pathname) ? "index.html" : null;
      if (!file) throw new ApiError(404, "Not found");
      const content = await readFile(new URL("../ui/" + file, import.meta.url));
      const mime = file === "app.js" ? "text/javascript" : file === "style.css" ? "text/css" : "text/html";
      return res.writeHead(200, { "content-type": mime + "; charset=utf-8" }).end(content);
    }

    const path = admin ? pathname.replace("/v1/admin/", "/v1/") : pathname;
    if (post && path === "/v1/runs" && project) {
      const runId = await plane.start(project, token, await body(req));
      return json(res, 202, { runId, status: "running" });
    }
    if (get && path === "/v1/runs") {
      const query = filters.parse(Object.fromEntries(searchParams));
      if (project && query.project) throw new ApiError(400, "Invalid filter");
      const runs = await store.list({ ...query, project: project?.slug ?? query.project, limit: query.limit ?? 100 });
      return json(res, 200, { projects: admin ? projects.map(p => p.slug) : undefined, runs: runs.map(view) });
    }
    const group = path.match(/^\/v1\/evals\/([\w-]{1,80})$/)?.[1];
    if (get && group) {
      const runs = await store.list({ project: project?.slug, evalGroupId: group });
      return json(res, 200, { evalGroupId: group, runs: runs.map(view) });
    }
    const match = path.match(/^\/v1\/runs\/([\w-]+)(?:\/(events|trace|messages|cancel))?$/);
    if (match) {
      const run = await store.get(match[1]!, project?.slug);
      if (!run) throw new ApiError(404, "Not found");
      const action = match[2];
      if (get && !action) return json(res, 200, view(run));
      if (get && action === "events") return stream(res, store, run, String(req.headers["last-event-id"] ?? "0"), plane);
      if (get && action === "trace") {
        const data = await plane.trace(run);
        return res.writeHead(200, { "content-type": "application/gzip",
          "content-disposition": 'attachment; filename="raw.ndjson.gz"' }).end(data);
      }
      if (post && action === "messages" && project) {
        plane.message(run.id, message.parse(await body(req)).text);
        return json(res, 202, { runId: run.id, status: "running" });
      }
      if (post && action === "cancel") {
        plane.cancel(run.id);
        return json(res, 202, { runId: run.id });
      }
    }
    throw new ApiError(404, "Not found");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error instanceof ApiError) return json(res, error.status, { error: error.message });
      if (error instanceof z.ZodError) return json(res, 400, { error: "Invalid request" });
      json(res, 500, { error: "Internal error" });
    });
  });
  return { server, async close() {
    const done = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await done;
    await plane.shutdown();
  } };
}
