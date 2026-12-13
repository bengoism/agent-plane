import { WorkerEntrypoint } from "cloudflare:workers";
import type { DurableObjectState, Fetcher, Hyperdrive, R2Bucket, Request as WorkerRequest } from "@cloudflare/workers-types";
import { Context, Effect, Layer, Schedule, Schema as S } from "effect";
import { RunContract } from "../contracts/index.ts";
import { HarnessError, WebhookDeliveryError, WebhookSsrfError } from "../errors.ts";
import { AnthropicManagedHarnessAdapter } from "../runner/anthropic-managed-adapter.ts";
import type { Project } from "../server/config.ts";
import { delivery, WebhookDispatcher } from "../server/dispatcher.ts";
import { createFetchHandler } from "../server/fetch.ts";
import { PgStoreLayer, ProjectDirectory } from "../storage/pg-store.ts";
import { R2BlobStoreLayer } from "../storage/r2-store.ts";
import { CloudflareContainerHarnessLayer, type Bindings, type ContainerBinding } from "./container-harness.ts";

interface Env extends Bindings {
  CONTROL: ContainerBinding;
  HYPERDRIVE: Hyperdrive;
  TRACES_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  ADMIN_TOKEN: string;
  PROJECT_SETTINGS: string;
  ANTHROPIC_API_KEY?: string;
  CODEX_API_KEY?: string;
}

const settings = S.Record(S.String, S.Struct({
  mcpUrls: S.Array(S.String), webhookSecret: S.optionalKey(S.String),
  agentId: S.optionalKey(S.String), environmentId: S.optionalKey(S.String),
}));

// Only the project's operator-pinned URL can receive signatures on Workers.
const webhooks = Layer.succeed(WebhookDispatcher, {
  destination: raw => {
    const url = URL.parse(raw);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
      return Effect.fail(new WebhookSsrfError());
    }
    return Effect.succeed({ url, host: url.hostname, address: url.hostname });
  },
  deliver: delivery(({ url }, headers, body) => Effect.tryPromise({
    try: async signal => {
      const response = await fetch(url, { method: "POST", headers, body, signal, redirect: "error" });
      await response.body?.cancel();
      if (!response.ok) throw new WebhookDeliveryError();
    },
    catch: () => new WebhookDeliveryError(),
  })),
});

async function initialize(env: Env) {
  if (!env.ADMIN_TOKEN || !env.RUNNER_SECRET) throw new Error("Missing secrets");
  const config = S.decodeUnknownSync(settings)(JSON.parse(env.PROJECT_SETTINGS));
  // PgStoreLayer retains only the directory and connection string, never a socket.
  const context = await Effect.runPromise(Effect.scoped(Layer.build(PgStoreLayer(env.HYPERDRIVE.connectionString))));
  const refresh = Context.get(context, ProjectDirectory).pipe(Effect.map(rows => rows.map((record): Project => {
    const { slug, apiKeyHash, defaultProfile, webhookUrl } = record;
    const project = Object.hasOwn(config, slug) ? config[slug] : undefined;
    const { agentId, environmentId, webhookSecret } = project ?? {};
    const apiKey = env.ANTHROPIC_API_KEY;
    return {
      slug, apiKeyHash, defaultProfile, webhookSecret, webhookUrl,
      mcpUrls: [...project?.mcpUrls ?? []], lockDestinations: true,
      adapters: {
        codex: env.CODEX_API_KEY ? CloudflareContainerHarnessLayer("codex", env) : undefined,
        "claude-sdk": apiKey ? CloudflareContainerHarnessLayer("claude-sdk", env) : undefined,
        "anthropic-managed": apiKey && agentId && environmentId
          ? AnthropicManagedHarnessAdapter.layer({ apiKey, agentId, environmentId }) : undefined,
      },
    };
  })));
  const projects = await Effect.runPromise(refresh);
  const storage = Layer.merge(Layer.succeedContext(context), R2BlobStoreLayer(env.TRACES_BUCKET));
  return createFetchHandler({ projects, adminToken: env.ADMIN_TOKEN }, storage, webhooks, async name => {
    const asset = await env.ASSETS.fetch("https://assets/" + name);
    if (!asset.ok) throw new Error("Missing asset");
    return asset.text();
  }, refresh);
}

// One owner for in-flight fibers, recovery and follow-up history, including admin cancellation.
export class ControlCoordinator {
  private state: DurableObjectState;
  private env: Env;
  private app?: ReturnType<typeof initialize>;
  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }
  async fetch(req: Request) {
    try {
      this.app ??= initialize(this.env).catch(() => {
        this.app = undefined;
        throw new Error("Initialization failed");
      });
      const app = await this.app;
      const response = await app.fetch(req);
      if (response.status === 202) this.state.waitUntil(app.idle());
      return response;
    } catch { return Response.json({ error: "Unavailable" }, { status: 503 }); }
  }
}

export default {
  fetch(request: Request, env: Env) {
    return env.CONTROL.getByName("control").fetch(request);
  },
};

type Policy = { origins: string[] };
export class LightEgress extends WorkerEntrypoint<Env, Policy> {
  async fetch(request: WorkerRequest) {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || !this.ctx.props.origins.includes(url.origin)) {
      return new Response(null, { status: 403 }) as unknown as import("@cloudflare/workers-types").Response;
    }
    return fetch(request as unknown as Request, { redirect: "manual" }) as unknown as Promise<import("@cloudflare/workers-types").Response>;
  }
}

type Exports = { LightEgress(options: { props: Policy }): Fetcher };
class RunnerContainer {
  protected light = false;
  private state: DurableObjectState;
  private env: Env;
  private cancelled = false;
  private ready = false;
  constructor(state: DurableObjectState, env: Env) { this.state = state; this.env = env; }

  async fetch(request: Request) {
    const container = this.state.container!;
    const path = new URL(request.url).pathname;
    const forward = () => {
      const req = new Request("http://container" + path, request);
      req.headers.delete("host");
      return container.getTcpPort(8080).fetch(req as unknown as WorkerRequest) as unknown as Promise<Response>;
    };
    try {
      if (path.endsWith("/cancel")) {
        this.cancelled = true;
        if (this.ready && container.running) return await forward();
        if (container.running) await container.destroy();
        return new Response(null, { status: 204 });
      }
      const config = S.decodeUnknownSync(RunContract)(await request.clone().json());
      if (this.cancelled || container.running) return new Response(null, { status: 409 });
      const codex = config.harness === "codex";
      const key = codex ? "CODEX_API_KEY" : "ANTHROPIC_API_KEY";
      if (this.light) {
        const origins = [...new Set([codex ? "https://api.openai.com" : "https://api.anthropic.com",
          ...config.mcpServers.map(s => new URL(s.url).origin)])];
        const handler = (this.state.exports as Exports).LightEgress({ props: { origins } });
        for (const origin of origins) await container.interceptOutboundHttps(new URL(origin).hostname, handler);
      }
      if (this.cancelled) return new Response(null, { status: 409 });
      container.start({ image: container.images.base!, enableInternet: !this.light,
        instance: this.light ? "standard-1" : "standard-3",
        env: { RUNNER_SECRET: this.env.RUNNER_SECRET, [key]: this.env[key]! } });
      await container.setInactivityTimeout(30000);
      const probe = Effect.tryPromise({
        try: async signal => {
          if (this.cancelled) throw new HarnessError();
          const res = await container.getTcpPort(8080).fetch(new Request("http://container/healthz", { signal }) as unknown as WorkerRequest);
          await res.body?.cancel();
          if (!res.ok) throw new HarnessError();
        },
        catch: () => new HarnessError(),
      });
      await Effect.runPromise(probe.pipe(Effect.retry({ schedule: Schedule.spaced(250), times: 120,
        while: () => !this.cancelled }), Effect.timeout(35000)));
      if (this.cancelled) return new Response(null, { status: 409 });
      this.ready = true;
      return await forward();
    } catch {
      if (container.running) await container.destroy().catch(() => {});
      return new Response(null, { status: 502 });
    }
  }
}

export class StudioHeavyContainer extends RunnerContainer {}
export class LightMcpContainer extends RunnerContainer { protected override light = true; }
