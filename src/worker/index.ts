import { capacity, type LimitEnv } from "../server/config.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { DurableObjectState, Fetcher, Hyperdrive, R2Bucket, Request as WorkerRequest } from "@cloudflare/workers-types";
import { Effect, Layer, Schedule, Schema as S } from "effect";
import { runnerPolicy, stockImage } from "../contracts/environments.ts";
import { RunContract } from "../contracts/index.ts";
import { HarnessError } from "../errors.ts";
import { encryptionKey } from "../storage/crypto.ts";
import { workerWebhooks } from "./destination.ts";
import { createFetchHandler } from "../server/fetch.ts";
import { PgStoreLayer } from "../storage/pg-store.ts";
import { R2BlobStoreLayer } from "../storage/r2-store.ts";
import { CloudflareContainerHarnessLayer, egress, permits, runResponse, webhookStart, type Policy, type Bindings, type ContainerBinding } from "./container-harness.ts";

interface Env extends Bindings, LimitEnv {
  CONTROL: ContainerBinding;
  HYPERDRIVE: Hyperdrive;
  TRACES_BUCKET: R2Bucket;
  ASSETS: Fetcher;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
  ANTHROPIC_API_KEY?: string;
  CODEX_API_KEY?: string;
  GEMINI_API_KEY?: string;
  OPENAI_MANAGED_API_KEY?: string;
  GOOGLE_MANAGED_API_KEY?: string;
  GOOGLE_MANAGED_RETAIN_INTERACTIONS?: string;
}

async function initialize(env: Env) {
  if (!env.ADMIN_TOKEN || !env.RUNNER_SECRET) throw new Error("Missing secrets");
  const key = await Effect.runPromise(encryptionKey(env.ENCRYPTION_KEY));
  const storage = Layer.merge(PgStoreLayer(env.HYPERDRIVE.connectionString), R2BlobStoreLayer(env.TRACES_BUCKET));
  return createFetchHandler({
    encryptionKey: key, adminToken: env.ADMIN_TOKEN,
    limits: capacity(env),
    retainGoogleInteractions: env.GOOGLE_MANAGED_RETAIN_INTERACTIONS === "true",
    platform: { codexApiKey: env.CODEX_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, geminiApiKey: env.GEMINI_API_KEY,
      openaiManagedApiKey: env.OPENAI_MANAGED_API_KEY, googleManagedApiKey: env.GOOGLE_MANAGED_API_KEY },
    adapters: {
      agy: CloudflareContainerHarnessLayer("agy", env),
      codex: CloudflareContainerHarnessLayer("codex", env),
      "claude-sdk": CloudflareContainerHarnessLayer("claude-sdk", env),
    },
  }, storage, workerWebhooks(env), async name => {
    const asset = await env.ASSETS.fetch("https://assets/" + name);
    if (!asset.ok) throw new Error("Missing asset");
    return asset.text();
  });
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

export class RunnerEgress extends WorkerEntrypoint<Env, Policy> {
  async fetch(request: WorkerRequest) {
    const url = new URL(request.url);
    if (!permits(url, this.ctx.props)) {
      return new Response(null, { status: 403 }) as unknown as import("@cloudflare/workers-types").Response;
    }
    return fetch(request as unknown as Request, { redirect: "manual" }) as unknown as Promise<import("@cloudflare/workers-types").Response>;
  }
}

type Exports = { RunnerEgress(options: { props: Policy }): Fetcher };
export class RunnerContainer {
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
      req.headers.delete("x-runner-policy");
      return container.getTcpPort(8080).fetch(req as unknown as WorkerRequest) as unknown as Promise<Response>;
    };
    try {
      if (path.endsWith("/cancel")) {
        this.cancelled = true;
        if (this.ready && container.running) return await forward();
        if (container.running) await container.destroy();
        return new Response(null, { status: 204 });
      }
      if (path === "/internal/webhook") {
        // A separate named instance, isolated from every run. Only signed bytes
        // enter this container, never the webhook signing key or provider keys.
        if (!container.running) container.start(webhookStart(container.images.minimal!, this.env.RUNNER_SECRET));
        await container.setInactivityTimeout(30_000);
      } else {
        const config = S.decodeUnknownSync(RunContract)(await request.clone().json());
        if (this.cancelled || container.running) return new Response(null, { status: 409 });
        const policy = S.decodeUnknownSync(runnerPolicy)(JSON.parse(request.headers.get("x-runner-policy") ?? "null"));
        if (!request.headers.get("x-provider-api-key") || !stockImage(policy)) return new Response(null, { status: 422 });
        const { origins, unrestricted, hosts } = egress(config, policy);
        const handler = (this.state.exports as Exports).RunnerEgress({ props: { origins, unrestricted } });
        for (const host of hosts) await container.interceptOutboundHttps(host, handler);
        if (this.cancelled) return new Response(null, { status: 409 });
        container.start({ image: container.images[policy.imageRef]!, enableInternet: false, instance: policy.resourceTier,
          env: { RUNNER_SECRET: this.env.RUNNER_SECRET,
            ...(policy.allowShell && policy.imageRef !== "minimal" && config.containerProfile !== "minimal"
              ? { RUNNER_ALLOW_SHELL: "1" } : {}),
            NODE_EXTRA_CA_CERTS: "/etc/cloudflare/certs/cloudflare-containers-ca.crt" } });
        await container.setInactivityTimeout(Math.min(Math.max(config.budget.timeoutMs + 60_000, 120_000), 6 * 3_600_000));
      }
      const probe = Effect.tryPromise({
        try: async signal => {
          if (this.cancelled) throw new HarnessError();
          const res = await container.getTcpPort(8080).fetch(new Request("http://container/healthz", { signal }) as unknown as WorkerRequest);
          await res.body?.cancel();
          if (!res.ok) throw new HarnessError();
        },
        catch: () => new HarnessError(),
      });
      await Effect.runPromise(probe.pipe(Effect.retry({ schedule: Schedule.spaced(250), times: 240,
        while: () => !this.cancelled }), Effect.timeout(60_000)));
      if (this.cancelled) return new Response(null, { status: 409 });
      this.ready = true;
      const response = await forward();
      if (path === "/internal/webhook") return response;
      return runResponse(response, () => this.state.waitUntil(container.destroy().catch(() => {})));
    } catch {
      if (path !== "/internal/webhook" && container.running) await container.destroy().catch(() => {});
      return new Response(null, { status: 502 });
    }
  }
}
