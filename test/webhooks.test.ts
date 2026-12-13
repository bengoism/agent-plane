import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { deliver, destination, publicAddress } from "../src/server/webhooks.ts";
import { mask } from "../src/runner/redact.ts";

test("webhook destinations reject non-global IPv4/IPv6, mixed DNS answers and URL tricks", async () => {
  for (const host of [
    "127.1", "2130706433", "0x7f000001", "0.0.0.0", "127.5.6.7", "10.0.0.1", "172.20.1.1",
    "192.168.3.2", "100.100.100.200", "169.254.169.254", "168.63.129.16", "224.1.1.1",
    "[::]", "[::1]", "[fc00::1]", "[fd00:ec2::254]", "[fe80::1]", "[::ffff:10.1.1.1]",
    "[64:ff9b::a00:1]", "[2002:7f00:1::]", "[2001:db8::1]", "name:pass@8.8.8.8",
  ]) await assert.rejects(destination("https://" + host + "/"));
  await assert.rejects(destination("http://8.8.8.8"));
  await assert.rejects(destination("https://mixed.test", false, async () => ["8.8.8.8", "10.1.1.1"]));
  assert(publicAddress("2606:4700:4700::1111"));
  assert.equal((await destination("https://public.test", false, async () => ["8.8.8.8"])).address, "8.8.8.8");
});

test("Standard Webhooks sign exact bytes with stable retry id and pin the resolved IP", async t => {
  const calls: { host: string; id: string; ts: string; signature: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const field = (name: string) => String(req.headers["webhook-" + name]);
    calls.push({ host: req.headers.host!, id: field("id"), ts: field("timestamp"), signature: field("signature"), body });
    res.writeHead(calls.length === 1 ? 503 : 204).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const host = "receiver.invalid:" + addr.port;
  const target = await destination("http://" + host, true, async () => ["127.0.0.1"]);
  const event = { type: "run.completed" as const, runId: "demo", status: "completed", costUsdNanos: 123 };
  const secret = randomBytes(32);
  assert(await deliver(target, "whsec_" + secret.toString("base64"), event));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.host, host);
    assert.equal(call.id, calls[0]!.id);
    assert.match(call.ts, /^\d{10}$/);
    assert.equal(call.body, JSON.stringify(event));
    assert.equal(call.signature, "v1," + createHmac("sha256", secret)
      .update([call.id, call.ts, call.body].join(".")).digest("base64"));
  }
});

test("delivery times out, never follows redirects and stops after three attempts", async t => {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url!);
    if (calls.length > 1) res.writeHead(307, { location: "/other" }).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const target = await destination("http://127.0.0.1:" + addr.port, true);
  assert.equal(await deliver(target, randomBytes(32).toString("hex"),
    { type: "run.failed", status: "failed", costUsdNanos: 0, runId: "test" }, 250), false);
  assert.deepEqual(calls, ["/", "/", "/"]);
});

test("redaction matches overlapping credentials on original input with bounded output", () => {
  assert.equal(mask("e", Array(20).fill("e")), "[redacted]");
  assert.equal(mask("sk-Bearer secret-value", []), "[redacted]");
  assert.equal(mask("abcd", ["abc", "bcd"]), "[redacted]");
  assert.doesNotMatch(mask("bengt_run_sensitive Bearer private", ["e", "bengt"]), /sensitive|private/);
  assert.equal(mask("e".repeat(5000), ["e"]), "[redacted]");
});
