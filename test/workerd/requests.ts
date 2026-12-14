import { exerciseContainer } from "./container.ts";
import { Effect } from "effect";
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
  async fetch(request: Request) {
    const params = new URL(request.url).searchParams;
    const end = params.get("end");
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
