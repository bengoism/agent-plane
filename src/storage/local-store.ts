import { Context, Effect, Layer } from "effect";
import { StorageError } from "../errors.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NormalizedRunEvent } from "../contracts/index.ts";
import { type ProjectFilter, type ProjectRecord, type CleanupHandle, ControlPlaneStore, type Filters, type Run, TraceBlobStore } from "./index.ts";

import { projectRow } from "./project-row.ts";

const sql = <A>(task: () => A) => Effect.try({ try: task, catch: () => new StorageError() });
const file = <A>(task: () => Promise<A>) => Effect.tryPromise({ try: task, catch: () => new StorageError() });

export class LocalStore implements ControlPlaneStore {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "plane.sqlite"));
    try {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects(
        id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, default_profile TEXT NOT NULL,
        digest BLOB UNIQUE NOT NULL CHECK(length(digest)=32), api_key_prefix TEXT NOT NULL, mcp_urls TEXT NOT NULL,
        webhook_url TEXT, hook BLOB, keys_enc BLOB, provider_flags TEXT NOT NULL,
        monthly_budget_nanodollars INTEGER CHECK(monthly_budget_nanodollars > 0),
        status TEXT NOT NULL CHECK(status IN ('active','suspended')), revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, project TEXT, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS cleanup(id TEXT PRIMARY KEY REFERENCES runs(id), handle TEXT);
      CREATE INDEX IF NOT EXISTS tenant ON runs(project);
      CREATE TABLE IF NOT EXISTS events(id TEXT REFERENCES runs(id), seq INTEGER, payload TEXT, PRIMARY KEY(id,seq));
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() { this.db.close(); }

  projects({ slug, digest, includeReservations }: ProjectFilter = {}) {
    return sql(() => this.db.prepare(`SELECT p.*,
        (SELECT coalesce(sum(CASE WHEN ? AND json_extract(snapshot,'$.status')='running'
           THEN max(json_extract(snapshot,'$.maxUsdNanos'),json_extract(snapshot,'$.usage.costUsdNanos'))
           ELSE json_extract(snapshot,'$.usage.costUsdNanos') END - coalesce(json_extract(snapshot,'$.monthBaseNanos'),0)),0) FROM runs
         WHERE project=p.slug AND substr(json_extract(snapshot,'$.startedAt'),1,7)=strftime('%Y-%m','now')) AS spend
      FROM projects p WHERE (? IS NULL OR slug=?) AND (? IS NULL OR digest=?) ORDER BY slug`)
      .all(includeReservations ? 1 : 0, slug ?? null, slug ?? null, digest ?? null, digest ?? null).map(projectRow));
  }

  saveProject(p: ProjectRecord) {
    return sql(() => {
      const args = [p.name, p.defaultProfile, p.apiKeyHash, p.apiKeyPrefix, JSON.stringify(p.mcpUrls),
        p.webhookUrl, p.webhookSecretEnc, p.providerKeysEnc, JSON.stringify(p.providers), p.monthlyBudgetNanos,
        p.status, p.id, p.slug];
      const result = p.revision === 0
        ? this.db.prepare(`INSERT INTO projects(name,default_profile,digest,api_key_prefix,mcp_urls,webhook_url,
            hook,keys_enc,provider_flags,monthly_budget_nanodollars,status,id,slug)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM runs WHERE project=?)
          ON CONFLICT DO NOTHING`).run(...args, p.slug)
        : this.db.prepare(`UPDATE projects SET name=?,default_profile=?,digest=?,api_key_prefix=?,mcp_urls=?,
            webhook_url=?,hook=?,keys_enc=?,provider_flags=?,monthly_budget_nanodollars=?,status=?,
            updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),revision=revision+1 WHERE id=? AND slug=? AND revision=?`)
          .run(...args, p.revision);
      return result.changes === 1;
    });
  }

  saveHandle(handle: CleanupHandle, project: string) {
    return sql(() => {
      const result = this.db.prepare(`INSERT INTO cleanup SELECT id,? FROM runs WHERE id=? AND project=?
        ON CONFLICT(id) DO UPDATE SET handle=excluded.handle`).run(JSON.stringify(handle), handle.runId, project);
      if (!result.changes) throw new StorageError();
    });
  }

  handles(project?: string) {
    return sql((): CleanupHandle[] => {
      return this.db.prepare("SELECT handle FROM cleanup JOIN runs USING(id) WHERE (? IS NULL OR project=?)")
        .all(project ?? null, project ?? null).map(row => JSON.parse(String(row.handle)));
    });
  }

  removeHandle(id: string, project?: string) {
    return sql(() => {
      const result = this.db.prepare(`DELETE FROM cleanup WHERE id IN
        (SELECT id FROM runs WHERE id=? AND (? IS NULL OR project=?))`).run(id, project ?? null, project ?? null);
      if (!result.changes) throw new StorageError();
    });
  }

  create(run: Run) {
    return sql(() => {
      this.db.prepare("INSERT INTO runs VALUES (?,?,?)").run(run.id, run.project, JSON.stringify(run));
    });
  }

  get(id: string, project?: string) {
    return sql((): Run | undefined => {
      const row = this.db.prepare("SELECT snapshot FROM runs WHERE id=? AND (? IS NULL OR project=?)")
        .get(id, project ?? null, project ?? null);
      return row && JSON.parse(String(row.snapshot));
    });
  }

  list(filters: Filters) {
    return sql((): Run[] => {
      const keys = ["project", "status", "harness", "evalGroupId"] as const;
      const active = keys.filter(k => filters[k] !== undefined);
      const where = active.map(k => k === "project" ? "project=?" : `json_extract(snapshot,'$.${k}')=?`);
      return this.db.prepare(`SELECT snapshot FROM runs WHERE ${where.join(" AND ") || "1"} ORDER BY rowid DESC LIMIT ?`)
        .all(...active.map(k => filters[k]!), filters.limit ?? -1).map(row => JSON.parse(String(row.snapshot)));
    });
  }

  append(run: Run, event: NormalizedRunEvent) {
    return sql(() => {
      this.db.exec("BEGIN");
      try {
        this.db.prepare("INSERT INTO events VALUES (?,?,?)").run(run.id, event.seq, JSON.stringify(event));
        const result = this.db.prepare(`UPDATE runs SET snapshot=? WHERE id=? AND project=?
          AND json_extract(snapshot,'$.lastSeq')=?`).run(JSON.stringify(run), run.id, run.project, run.lastSeq - 1);
        if (!result.changes || event.runId !== run.id || event.seq !== run.lastSeq) throw new StorageError();
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  events(id: string, after: number, project?: string) {
    return sql((): NormalizedRunEvent[] => {
      return this.db.prepare(`SELECT payload FROM events JOIN runs USING(id)
        WHERE id=? AND seq>? AND (? IS NULL OR project=?) ORDER BY seq LIMIT 200`)
        .all(id, after, project ?? null, project ?? null).map(row => JSON.parse(String(row.payload)));
    });
  }
}

export class LocalBlobs implements TraceBlobStore {
  private directory: string;
  constructor(directory: string) { this.directory = directory; }

  private path(key: string) {
    if (!/^[\w-]+\/[\w-]+\/raw\.ndjson\.gz$/.test(key)) throw new Error("Invalid key");
    return join(this.directory, key);
  }
  put(key: string, gzip: Uint8Array) {
    return file(async () => {
      const path = this.path(key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path + ".tmp", gzip, { mode: 0o600 });
      await rename(path + ".tmp", path);
    });
  }
  get(key: string) {
    return file(async () => {
      try { return await readFile(this.path(key)); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    });
  }
}

export const LocalStoreLayer = (directory: string) => Layer.effectContext(Effect.gen(function*() {
  const store = yield* Effect.acquireRelease(sql(() => new LocalStore(directory)),
    store => Effect.sync(() => store.close()));
  return Context.make(ControlPlaneStore, store).pipe(Context.add(TraceBlobStore, new LocalBlobs(directory)));
}));
