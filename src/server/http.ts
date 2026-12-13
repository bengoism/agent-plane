import { Effect, type Layer } from "effect";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { StorageError } from "../errors.ts";
import type { ControlPlaneStore, TraceBlobStore } from "../storage/index.ts";
import type { Options } from "./config.ts";
import { createFetchHandler } from "./fetch.ts";
import { NodeWebhooks } from "./webhooks.ts";

export async function createControlServer(options: Options,
  storage: Layer.Layer<ControlPlaneStore | TraceBlobStore, StorageError>) {
  const app = await createFetchHandler(options, storage, NodeWebhooks,
    name => readFile(new URL("../ui/" + name, import.meta.url), "utf8"));
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const port = req.socket.localPort;
    const host = req.headers.host;
    const local = req.socket.remoteAddress === "127.0.0.1" &&
      (host === "127.0.0.1:" + port || host === "localhost:" + port);
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, String(v));
      const init: RequestInit & { duplex: "half" } = {
        method: req.method, headers, signal: controller.signal, duplex: "half",
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req) as BodyInit,
      };
      const request = new Request((options.publicOrigin ?? "http://" + (host ?? "localhost")) + req.url, init);
      const response = await app.fetch(request, local);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.flushHeaders();
      if (response.body) await pipeline(response.body, res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    }
  });
  const shutdown = Effect.callback<void>(resume => {
    server.close(() => resume(Effect.void));
    server.closeAllConnections();
  }).pipe(Effect.ensuring(app.dispose));
  return { server, close: () => Effect.runPromise(shutdown) };
}
