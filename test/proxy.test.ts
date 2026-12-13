import { Effect, Exit, Scope } from "effect";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { EventBody } from "../src/contracts/index.ts";
import { startMcpProxy } from "../src/runner/mcp-proxy.ts";

async function setup(t: TestContext, handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const events: EventBody[] = [];
  const scope = Effect.runSync(Scope.make());
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  t.after(close);
  const proxy = await Effect.runPromise(startMcpProxy({
    name: "test", url: "http://127.0.0.1:" + address.port + "/fixed",
    bearerToken: "private", headers: { "X-Tenant": "sensitive" },
  }, e => events.push(e)).pipe(Scope.provide(scope)));
  assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
  return { ...proxy, close, events };
}

test("proxy fixes target and auth, filters headers, preserves MCP session, never logs body", async t => {
  const proxy = await setup(t, (req, res) => {
    assert.equal(req.url, "/fixed");
    assert.equal(req.headers.authorization, "Bearer private");
    assert.equal(req.headers["x-tenant"], "sensitive");
    assert.equal(req.headers["mcp-session-id"], "abc");
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(200, { "mcp-session-id": "xyz", "set-cookie": "private", "x-extra": "sensitive" });
    req.pipe(res);
  });
  const headers = { Authorization: "Bearer forged", cookie: "abc", "x-tenant": "wrong", "mcp-session-id": "abc" };
  const res = await fetch(proxy.url, { method: "POST", headers, body: "payload" });
  assert.equal(await res.text(), "payload");
  assert.equal(res.headers.get("mcp-session-id"), "xyz");
  assert.equal(res.headers.get("x-extra"), null);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal((await fetch(proxy.url, { method: "DELETE", headers })).status, 200);
  assert.equal(proxy.events.length, 2);
  assert(!/private|payload|sensitive|forged/.test(JSON.stringify(proxy.events)));
});

test("GET SSE streams before EOF, cleanup disconnects both ends", { timeout: 5000 }, async t => {
  const gone = Promise.withResolvers<void>();
  const proxy = await setup(t, (req, res) => {
    assert.equal(req.headers["last-event-id"], "17");
    res.on("close", gone.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" }).write("data: live\n\n");
  });
  const response = await fetch(proxy.url, { headers: { "last-event-id": "17" } });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: live\n\n");
  await proxy.close();
  await gone.promise;
  await assert.rejects(fetch(proxy.url));
});

test("no open forwarding, cross-origin requests, redirects or auth overrides", async t => {
  let calls = 0;
  const proxy = await setup(t, (_, res) => {
    calls++;
    res.writeHead(307, { location: "/elsewhere" }).end();
  });
  assert.equal((await fetch(proxy.url + "/other")).status, 403);
  assert.equal((await fetch(proxy.url, { headers: { Origin: "https://example.org" } })).status, 403);
  assert.equal((await fetch(proxy.url, { method: "PUT" })).status, 405);
  const response = await fetch(proxy.url);
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), null);
  assert.equal(calls, 1);
  for (const header of ["AUTHORIZATION", "Host", "Transfer-Encoding", "Content-Length"]) {
    await assert.rejects(Effect.runPromise(Effect.scoped(startMcpProxy({
      name: "test", url: proxy.url, bearerToken: "fake", headers: { [header]: "invalid" },
    }, () => assert.fail()))));
  }
});

test("proxy latency carries a bounded tool label without arguments or secrets", async t => {
  const proxy = await setup(t, (req, res) => req.pipe(res));
  for (const name of ["inspect_page", "private", "sensitive", "a".repeat(90)]) {
    const body = JSON.stringify({ method: "tools/call", params: { name, arguments: { secret: "hidden" } } });
    assert.equal(await (await fetch(proxy.url, { method: "POST", body })).text(), body);
  }
  assert.deepEqual(proxy.events.map(e => e.type === "status" && e.state === "mcp" && e.tool),
    ["inspect_page", undefined, undefined, undefined]);
  assert(!/private|sensitive|hidden/.test(JSON.stringify(proxy.events)));
});
