import { HttpContainerHarnessLayer } from "../runner/http-container-harness.ts";

export interface ContainerBinding {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}
export interface Bindings {
  STUDIO_HEAVY: ContainerBinding;
  LIGHT_MCP: ContainerBinding;
  RUNNER_SECRET: string;
}

export const CloudflareContainerHarnessLayer = (kind: "codex" | "claude-sdk", env: Bindings) =>
  HttpContainerHarnessLayer(kind, {
    secret: env.RUNNER_SECRET,
    target({ runId, containerProfile }) {
      const namespace = containerProfile === "studio-heavy" ? env.STUDIO_HEAVY : env.LIGHT_MCP;
      const target = namespace.getByName(runId + "-" + crypto.randomUUID());
      return { origin: "https://runner", fetch: request => target.fetch(request) };
    },
  });
