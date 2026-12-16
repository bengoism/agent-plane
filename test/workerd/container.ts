import { RunnerContainer } from "../../src/worker/index.ts";

export async function exerciseContainer(timeoutMs: number, end: string) {
  const imageRef = end === "error" ? "dev" : end === "cancel" || end === "empty" ? "browser-office" : "minimal";
  const allowShell = end !== "empty";
  const webhook = end === "webhook";
  const path = webhook ? "/internal/webhook" : "/internal/runs";
  const waits: Promise<void>[] = [];
  let inactivity = 0, destroyed = 0, cancelled = false;
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { source = controller; },
    cancel() { cancelled = true; },
  });
  const container = {
    running: false, images: { minimal: "minimal" },
    start({ env }: { env: Record<string, string> }) {
      if (env.RUNNER_ALLOW_SHELL !== (allowShell && imageRef !== "minimal" ? "1" : undefined)) throw new Error("Shell policy");
      this.running = true;
    },
    async interceptOutboundHttps() {},
    async setInactivityTimeout(ms: number) { inactivity = ms; },
    async destroy() { destroyed++; },
    getTcpPort: () => ({ async fetch(request: Request) {
      if (new URL(request.url).pathname === "/healthz") return new Response("ok");
      if (webhook || end === "empty") return new Response(null, { status: 204 });
      return new Response(body, { status: end === "rejected" ? 400 : 200,
        headers: { "content-type": "application/x-ndjson" } });
    } }),
  };
  const state = { container, exports: { RunnerEgress() {} }, waitUntil(task: Promise<void>) { waits.push(task); } };
  const runner = new RunnerContainer(state as unknown as ConstructorParameters<typeof RunnerContainer>[0],
    { RUNNER_SECRET: "test" } as ConstructorParameters<typeof RunnerContainer>[1]);
  const response = await runner.fetch(new Request("https://runner" + path, {
    method: "POST",
    headers: { "x-provider-api-key": "test", "x-runner-policy": JSON.stringify({
      imageRef, allowShell, egressMode: "restricted", resourceTier: "standard-1", allowedHosts: [],
    }) },
    body: JSON.stringify({ runId: "demo", model: "test", harness: "codex", containerProfile: imageRef,
      mcpServers: [], budget: { maxUsd: 1, softWarnUsd: 0.8, timeoutMs }, prompt: "go" }),
  }));
  const result = () => ({ status: response.status, inactivity, destroyed, waits: waits.length, cancelled });
  if (!response.ok || !response.body) return result();

  const reader = response.body.getReader();
  const line = '{"type":"run.started"}\n';
  source.enqueue(new TextEncoder().encode(line));
  const first = await reader.read();
  if (new TextDecoder().decode(first.value) !== line || destroyed || waits.length) throw new Error("Early cleanup or lost frame");
  const next = reader.read();
  if (end === "cancel") await reader.cancel();
  else if (end === "error") source.error(new Error("Stream failed"));
  else source.close();
  const outcome = await next.then(chunk => chunk.done ? "done" : "data", () => "error");
  await Promise.all(waits);
  return { ...result(), outcome };
}
