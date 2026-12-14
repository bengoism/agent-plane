import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { Effect } from "effect";
import { caEnvironment } from "../src/runner/ca-bundle.ts";
import { turnDirectories } from "../src/runner/workspace.ts";

// Use two public roots without depending on the host's trust store.
const system = rootCertificates[0]!, extra = rootCertificates[1]!;
const canonical = new X509Certificate(extra).toString();

test("one private scoped bundle preserves system roots and adds each extra root once", async () => {
  const path = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { cwd } = yield* turnDirectories(true);
    const systemPath = join(cwd, "system.pem"), extraPath = join(cwd, "extra.pem");
    writeFileSync(systemPath, system.trimEnd());
    writeFileSync(extraPath, [system.replaceAll("\n", "\r\n"), extra, canonical].join("\n"));
    const env = yield* caEnvironment(cwd, extraPath, systemPath);
    const path = join(cwd, "ca-bundle.pem");
    assert.deepEqual(env, {
      NODE_EXTRA_CA_CERTS: extraPath, SSL_CERT_FILE: path, CURL_CA_BUNDLE: path, REQUESTS_CA_BUNDLE: path,
    });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8"), system.trimEnd() + "\n" + canonical);
    return path;
  })));
  assert(!existsSync(path));
});

test("missing, unreadable or malformed extra CA leaves defaults alone and symlinks are never overwritten", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { cwd } = yield* turnDirectories(true);
    const input = join(cwd, "extra.pem"), output = join(cwd, "ca-bundle.pem");
    const missing = join(cwd, "missing");
    writeFileSync(input, "invalid");
    for (const path of [undefined, missing, cwd, input]) {
      assert.deepEqual(yield* caEnvironment(cwd, path, missing), {});
    }
    assert(!existsSync(output));
    writeFileSync(input, extra);
    symlinkSync(input, output);
    assert.deepEqual(yield* caEnvironment(cwd, output, missing), {});
    assert(yield* Effect.isFailure(caEnvironment(cwd, input, missing)));
    assert.equal(readFileSync(input, "utf8"), extra);
  })));
});

test("without system roots only active certificates from the extra file are trusted", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { cwd } = yield* turnDirectories(true);
    const input = join(cwd, "extra.pem");
    writeFileSync(input, "# " + system + "\n" + extra);
    const env = yield* caEnvironment(cwd, relative(process.cwd(), input), join(cwd, "missing"));
    assert.equal(env.NODE_EXTRA_CA_CERTS, input);
    assert.equal(readFileSync(env.SSL_CERT_FILE!, "utf8"), canonical);
  })));
});
