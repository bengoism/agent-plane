import { X509Certificate } from "node:crypto";
import { constants, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Effect } from "effect";
import { HarnessError } from "../errors.ts";

// Preserve the system bundle (including any trust metadata). Append only
// certificates, even when the operator's PEM contains other kinds of blocks.
function combine(system: string, extra: string) {
  const blocks = /^-----BEGIN CERTIFICATE-----[ \t]*\r?\n[^-]+^-----END CERTIFICATE-----[ \t]*$/gm;
  const certificates = extra.match(blocks);
  if (!certificates) return;
  const key = (pem: string) => pem.replace(/\s/g, "");
  const seen = new Set(system.match(blocks)?.map(key));
  const bundle = system ? [system.trimEnd()] : [];
  for (const pem of certificates) {
    const cert = new X509Certificate(pem).toString().trimEnd();
    const id = key(cert);
    if (!seen.has(id)) bundle.push(cert);
    seen.add(id);
  }
  return bundle.join("\n") + "\n";
}

export const caEnvironment = Effect.fnUntraced(function*(
  home: string, extraPath: string | undefined, systemPath = "/etc/ssl/certs/ca-certificates.crt",
): Effect.fn.Return<NodeJS.ProcessEnv, HarnessError> {
  if (!extraPath) return {};
  // Child processes change cwd before Node opens its extra roots.
  const nodePath = isAbsolute(extraPath) ? extraPath : resolve(extraPath);
  const extra = yield* Effect.tryPromise(signal => readFile(nodePath, {
    encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, signal,
  })).pipe(Effect.orElseSucceed(() => undefined));
  if (!extra) return {};

  const system = yield* Effect.tryPromise(signal => readFile(systemPath, { encoding: "utf8", signal }))
    .pipe(Effect.orElseSucceed(error => (error.cause as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined));
  if (system === undefined) return {};
  const bundle = yield* Effect.try(() => combine(system, extra)).pipe(Effect.orElseSucceed(() => undefined));
  if (!bundle) return {};

  // The scoped home owns this file. Never follow or replace an existing entry.
  const path = join(home, "ca-bundle.pem");
  yield* Effect.uninterruptible(Effect.tryPromise({
    try: signal => writeFile(path, bundle, { flag: "wx", mode: 0o600, signal }),
    catch: () => new HarnessError(),
  }));
  return { NODE_EXTRA_CA_CERTS: nodePath, SSL_CERT_FILE: path, CURL_CA_BUNDLE: path, REQUESTS_CA_BUNDLE: path };
});
