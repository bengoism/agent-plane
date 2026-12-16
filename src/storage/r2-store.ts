import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Layer } from "effect";
import { StorageError } from "../errors.ts";
import { traceFrameBytes } from "../contracts/stream.ts";
import { TraceBuffer, truncated, turnBytes } from "./trace.ts";
import { TraceBlobStore } from "./index.ts";

export interface Bucket {
  get(key: string): Promise<{ size: number; body: { cancel(): Promise<void> }; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
  delete(key: string): Promise<void>;
}

function operation<A>(key: string, task: () => Promise<A>) {
  return Effect.tryPromise({
    try: async () => {
      if (!/^[\w-]+\/[\w-]+\/raw\.ndjson\.gz$/.test(key)) throw new StorageError();
      return task();
    },
    catch: () => new StorageError(),
  });
}

// Allow one full new turn after a capped object, including gzip overhead.
const storedBytes = 2 * turnBytes;
const inputBytes = storedBytes + turnBytes;
const overhead = 64 * 1024;

function cleanTrace(data: Uint8Array, secrets: readonly string[]) {
  if (data.byteLength > inputBytes + overhead) return gzipSync(truncated);
  let raw: Buffer;
  try {
    raw = gunzipSync(data, { maxOutputLength: inputBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return gzipSync(truncated);
    throw error;
  }
  const clean = new TraceBuffer(storedBytes);
  for (let start = 0; start < raw.length && !clean.full;) {
    const newline = raw.indexOf(10, start);
    const end = newline < 0 ? raw.length : newline;
    if (end - start + 1 > traceFrameBytes) clean.truncate();
    else if (end > start) clean.append(JSON.parse(raw.toString("utf8", start, end)), secrets);
    start = end + 1;
  }
  return clean.gzip();
}

export class R2BlobStore implements TraceBlobStore {
  private bucket: Bucket;
  constructor(bucket: Bucket) { this.bucket = bucket; }

  get(key: string) {
    return operation(key, async () => {
      const result = await this.bucket.get(key);
      if (result && result.size > storedBytes + overhead) {
        await result.body.cancel();
        return gzipSync(truncated);
      }
      if (result) return new Uint8Array(await result.arrayBuffer());
    });
  }

  put(key: string, data: Uint8Array, secrets: readonly string[] = []) {
    return operation(key, async () => {
      // Recheck at the storage boundary and coalesce all turns into one gzip member.
      await this.bucket.put(key, cleanTrace(data, secrets), { httpMetadata: { contentType: "application/gzip" } });
    });
  }

  delete(key: string) {
    return operation(key, () => this.bucket.delete(key));
  }
}

export const R2BlobStoreLayer = (bucket: Bucket) => Layer.succeed(TraceBlobStore, new R2BlobStore(bucket));
