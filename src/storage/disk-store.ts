import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { cleanTrace, maxStoredBytes, truncated } from "./trace.ts";
import { Effect, Layer } from "effect";
import { StorageError } from "../errors.ts";
import { TraceBlobStore } from "./index.ts";

const file = <A>(task: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: task, catch: () => new StorageError() });

export class LocalBlobs implements TraceBlobStore {
  private directory: string;
  constructor(directory: string) { this.directory = directory; }

  // The root is operator-owned. Never follow links in a project or run path.
  private async path(key: string, create: boolean) {
    if (!/^[\w-]+\/[\w-]+\/raw\.ndjson\.gz$/.test(key)) throw new StorageError();
    let dir = this.directory;
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const segment of key.split("/").slice(0, 2)) {
      dir = join(dir, segment);
      if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw new StorageError();
    }
    return join(dir, "raw.ndjson.gz");
  }

  put(key: string, gzip: Uint8Array, secrets: readonly string[] = []) {
    return file(async signal => {
      const path = await this.path(key, true);
      const tmp = path + "." + randomUUID();
      try {
        await writeFile(tmp, cleanTrace(gzip, secrets), { mode: 0o600, flag: "wx", signal });
        await rename(tmp, path);
      } finally { await rm(tmp, { force: true }); }
    });
  }

  get(key: string) {
    return file(async signal => {
      try {
        const path = await this.path(key, false);
        const stat = await lstat(path);
        if (!stat.isFile()) throw new StorageError();
        if (stat.size > maxStoredBytes) return gzipSync(truncated);
        return await readFile(path, { signal });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    });
  }
}

export const DiskBlobStoreLayer = (directory: string) => Layer.succeed(TraceBlobStore, new LocalBlobs(directory));
