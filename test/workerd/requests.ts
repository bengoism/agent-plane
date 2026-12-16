import { gzipSync, gunzipSync } from "node:zlib";
import { R2BlobStore } from "../../src/storage/r2-store.ts";
import { exerciseContainer } from "./container.ts";
import type { Fetcher } from "@cloudflare/workers-types";
import { createFetchHandler } from "../../src/server/fetch.ts";
import { WebhookDispatcher } from "../../src/server/dispatcher.ts";
import { ControlPlaneStore, TraceBlobStore } from "../../src/storage/index.ts";
import { encryptionKey } from "../../src/storage/crypto.ts";
import { Effect, Layer } from "effect";
import { AnthropicManagedHarnessAdapter } from "../../src/runner/anthropic-managed-adapter.ts";
import { workerDestination } from "../../src/worker/destination.ts";

// Let workerd validate the real request options before stubbing the network.
const respond: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.redirect !== "manual" || !init?.signal || request.signal.aborted) throw new Error("Invalid request");
  const url = new URL(request.url);
  if (url.pathname === "/dns-query") {
    const type = Number(url.searchParams.get("type"));
    return Response.json({ Status: 0, Answer: type === 28 ? [{ type, data: "2606:4700:4700::1111" }] : [] });
  }
  if (url.pathname === "/v1/sessions/session/archive" && request.method === "POST") {
    return new Response(null, { status: 204 });
  }
  throw new Error("Unexpected request");
};

export default {
  async fetch(request: Request, env: { ASSETS: Fetcher }) {
    if (new URL(request.url).pathname.startsWith("/ui")) {
      // Only startup recovery needs storage for static requests.
      const unused = () => Effect.die("Unexpected service call");
      const storage = Layer.merge(Layer.succeed(ControlPlaneStore, {
        handles: () => Effect.succeed([]), list: () => Effect.succeed([]),
        environments: unused, createEnvironment: unused, patchEnvironment: unused, projects: unused, saveProject: unused,
        saveHandle: unused, removeHandle: unused, create: unused, get: unused, append: unused, events: unused,
      }), Layer.succeed(TraceBlobStore, { get: unused, put: unused }));
      const webhooks = Layer.succeed(WebhookDispatcher, { destination: unused, deliver: unused });
      return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const key = yield* encryptionKey("00".repeat(32));
        const app = yield* Effect.acquireRelease(Effect.tryPromise(() => createFetchHandler({
          encryptionKey: key, adapters: {}, adminToken: "inspector",
        }, storage, webhooks, async name => {
          const asset = await env.ASSETS.fetch("https://assets/" + name);
          if (!asset.ok) throw new Error("Missing test asset");
          return asset.text();
        })), value => value.dispose);
        return yield* Effect.tryPromise(() => app.fetch(request));
      })));
    }
    const params = new URL(request.url).searchParams;
    const end = params.get("end");
    if (end === "trace") {
      let trace = "";
      const store = new R2BlobStore({
        async get() { return null; }, async delete() {},
        async put(_key, bytes) { trace = gunzipSync(bytes).toString(); },
      });
      const large = gzipSync(Buffer.alloc(7 * 1024 * 1024));
      await Effect.runPromise(store.put("demo/run/raw.ndjson.gz", large));
      return Response.json(JSON.parse(trace));
    }
    if (end) return Response.json(await exerciseContainer(Number(params.get("budget")), end));
    const managed = new AnthropicManagedHarnessAdapter({
      apiKey: "test", agentId: "agent", environmentId: "env", fetch: respond,
    });
    const address = await Effect.runPromise(workerDestination("https://hooks.example.com", respond).pipe(
      Effect.map(target => target.address), Effect.orElseSucceed(() => null)));
    const archived = await Effect.runPromise(Effect.isSuccess(managed.closeSession("session")));
    return Response.json({ address, archived });
  },
};
