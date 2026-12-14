import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { rootCertificates } from "node:tls";

export async function extraCA(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "extra-ca-"));
  const previous = process.env.NODE_EXTRA_CA_CERTS;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = previous;
    return rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, "extra.pem");
  await writeFile(path, rootCertificates[0]!);
  process.env.NODE_EXTRA_CA_CERTS = path;
  return path;
}

export function batch(input: number, id = "1", { cached = 0, writes = 0, output = 0 } = {}) {
  const values = {
    "event.kind": "response.completed", input_token_count: String(input),
    cached_token_count: String(cached), cache_write_token_count: String(writes), output_token_count: String(output),
  };
  return JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{
    timeUnixNano: "0", observedTimeUnixNano: id,
    attributes: Object.entries(values).map(([key, n]) => ({
      key, value: key.includes("cache") ? { intValue: n } : { stringValue: n },
    })),
  }] }] }] });
}
