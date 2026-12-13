import { HttpContainerHarnessLayer } from "../runner/http-container-harness.ts";
import { stockImage, validHost, type RunnerPolicy } from "../contracts/environments.ts";
import type { RunConfig } from "../contracts/index.ts";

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

export function egress(config: RunConfig, policy: RunnerPolicy) {
  const unrestricted = policy.egressMode === "unrestricted";
  const origins = [...new Set([config.harness === "codex" ? "https://api.openai.com" : "https://api.anthropic.com",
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

export const CloudflareContainerHarnessLayer = (kind: "codex" | "claude-sdk", env: Bindings) =>
  HttpContainerHarnessLayer(kind, {
    secret: env.RUNNER_SECRET,
    target({ runId }, policy) {
      if (!policy || !stockImage(policy)) return;
      const { imageRef, resourceTier, egressMode, allowedHosts } = policy;
      const target = env.RUNNER.getByName(runId + "-" + crypto.randomUUID());
      return { origin: "https://runner", fetch(request) {
        request.headers.set("x-runner-policy", JSON.stringify({ imageRef, resourceTier, egressMode, allowedHosts }));
        return target.fetch(request);
      } };
    },
  });
