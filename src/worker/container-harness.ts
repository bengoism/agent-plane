import { HttpContainerHarnessLayer } from "../runner/http-container-harness.ts";
import { stockImage, validHost, type RunnerPolicy } from "../contracts/environments.ts";
import type { RunConfig, RunnerKind } from "../contracts/index.ts";

export interface ContainerBinding {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}
export interface Bindings {
  RUNNER: ContainerBinding;
  RUNNER_SECRET: string;
}

export function webhookStart(minimal: string, secret: string) {
  return { image: minimal, enableInternet: true, instance: "standard-1" as const,
    env: { RUNNER_SECRET: secret, WEBHOOK_ONLY: "1" } };
}

// A run owns its container until the last frame, including any late traces.
export function runResponse(response: Response, destroy: () => void) {
  if (!response.ok || !response.body) {
    destroy();
    return response;
  }
  const reader = response.body.getReader();
  // The reader closes on EOF, upstream failure and downstream cancellation.
  void reader.closed.then(destroy, destroy);
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 }), response);
}

export function egress(config: RunConfig, policy: RunnerPolicy) {
  const unrestricted = policy.egressMode === "unrestricted";
  const provider = config.harness === "codex" ? "https://api.openai.com"
    : config.harness === "agy" ? "https://generativelanguage.googleapis.com" : "https://api.anthropic.com";
  const origins = [...new Set([provider,
    ...config.mcpServers.map(server => new URL(server.url).origin),
    ...policy.allowedHosts.map(host => "https://" + host)])];
  return { origins, unrestricted, hosts: unrestricted ? ["*"] : [...new Set(origins.map(origin => new URL(origin).hostname))] };
}

export type Policy = { origins: string[]; unrestricted: boolean };

export function permits(url: URL, { origins, unrestricted }: Policy) {
  // Honor exact approved MCP origins even when they use an absolute DNS name.
  return url.protocol === "https:" && !url.username && !url.password &&
    (origins.includes(url.origin) || (unrestricted && !url.port && validHost(url.hostname)));
}

export const CloudflareContainerHarnessLayer = (kind: RunnerKind, env: Bindings) =>
  HttpContainerHarnessLayer(kind, {
    secret: env.RUNNER_SECRET,
    target({ runId }, policy) {
      if (!policy || !stockImage(policy)) return;
      const { imageRef, resourceTier, egressMode, allowedHosts, allowShell } = policy;
      const target = env.RUNNER.getByName(runId + "-" + crypto.randomUUID());
      return { origin: "https://runner", fetch(request) {
        request.headers.set("x-runner-policy", JSON.stringify({ imageRef, resourceTier, egressMode, allowedHosts, allowShell }));
        return target.fetch(request);
      } };
    },
  });
