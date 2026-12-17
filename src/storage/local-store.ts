import { slugPattern, type Environment, type EnvironmentPatch } from "../contracts/environments.ts";
import { environmentParams, environmentRow } from "./environment-row.ts";
import { Context, Effect, Layer } from "effect";
import { StorageError } from "../errors.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { NormalizedRunEvent } from "../contracts/index.ts";
import { type ProjectFilter, type ProjectRecord, type CleanupHandle, ControlPlaneStore, type Filters, type Run, TraceBlobStore } from "./index.ts";
import { LocalBlobs } from "./disk-store.ts";
import { projectRow } from "./project-row.ts";

export { LocalBlobs };

const sql = <A>(task: () => A) => Effect.try({ try: task, catch: () => new StorageError() });

export class LocalStore implements ControlPlaneStore {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "plane.sqlite"));
    try {
      this.db.exec(`
      BEGIN IMMEDIATE;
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
      CREATE TABLE IF NOT EXISTS environments(
        slug TEXT PRIMARY KEY NOT NULL CHECK(length(slug) BETWEEN 2 AND 49 AND slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*'),
        name TEXT NOT NULL, image_ref TEXT NOT NULL, egress_mode TEXT NOT NULL CHECK(egress_mode IN ('restricted','unrestricted')),
        allowed_hosts TEXT NOT NULL DEFAULT '[]' CHECK(json_type(allowed_hosts)='array'),
        resource_tier TEXT NOT NULL DEFAULT 'standard-1' CHECK(resource_tier IN ('standard-1','standard-2','standard-3')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier) VALUES
        ('minimal','Minimal','minimal','restricted','standard-1'),
        ('dev','Development','dev','restricted','standard-2')
        ON CONFLICT(slug) DO NOTHING;
      `);
      if (this.db.prepare("PRAGMA user_version").get()?.user_version === 0) this.db.exec(`
        INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier,enabled)
        SELECT 'studio-heavy','Browser and office','browser-office','restricted','standard-3',0
        WHERE EXISTS (SELECT 1 FROM projects WHERE default_profile='studio-heavy')
           OR EXISTS (SELECT 1 FROM runs WHERE json_extract(snapshot,'$.profile')='studio-heavy')
        ON CONFLICT(slug) DO NOTHING;
        UPDATE projects SET default_profile='minimal' WHERE default_profile='light-mcp';
        UPDATE runs SET snapshot=json_set(snapshot,'$.profile','minimal') WHERE json_extract(snapshot,'$.profile')='light-mcp';
        PRAGMA user_version=1;
      `);
      if (this.db.prepare("PRAGMA user_version").get()?.user_version === 1) this.db.exec(`
        ALTER TABLE environments ADD COLUMN allow_shell INTEGER NOT NULL DEFAULT 0 CHECK(allow_shell IN (0,1));
        UPDATE environments SET allow_shell=1, updated_at=CURRENT_TIMESTAMP WHERE slug='dev';
        INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier,allow_shell,enabled)
        VALUES ('browser-office','Browser and office','browser-office','restricted','standard-3',1,1)
        ON CONFLICT(slug) DO NOTHING;
        PRAGMA user_version=2;
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() { this.db.close(); }

  environments(project?: string, slug?: string) {
    return sql(() => this.db.prepare(`SELECT * FROM environments WHERE (? IS NULL OR enabled=1)
      AND (? IS NULL OR slug=?) ORDER BY slug`).all(project ?? null, slug ?? null, slug ?? null).map(environmentRow));
  }

  createEnvironment(value: Environment) {
    return sql(() => {
      const row = this.db.prepare(`INSERT INTO environments(slug,name,image_ref,egress_mode,allowed_hosts,resource_tier,enabled,allow_shell)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(slug) DO NOTHING RETURNING *`).get(...environmentParams(value.slug, value));
      return row && environmentRow(row);
    });
  }

  patchEnvironment(slug: string, value: EnvironmentPatch) {
    return sql(() => {
      const [id, ...params] = environmentParams(slug, value);
      const row = this.db.prepare(`UPDATE environments SET name=coalesce(?,name),image_ref=coalesce(?,image_ref),
        egress_mode=coalesce(?,egress_mode),allowed_hosts=coalesce(?,allowed_hosts),resource_tier=coalesce(?,resource_tier),
        enabled=coalesce(?,enabled),allow_shell=coalesce(?,allow_shell),updated_at=CURRENT_TIMESTAMP
        WHERE slug=? RETURNING *`).get(...params, id!);
      return row && environmentRow(row);
    });
  }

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
      if (!slugPattern.test(p.defaultProfile)) throw new StorageError();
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
      if (!slugPattern.test(run.profile)) throw new StorageError();
      this.db.prepare("INSERT INTO runs VALUES (?,?,?)").run(run.id, run.project, JSON.stringify(run));
    });
  }

  get(id: string, project?: string) {
    return sql((): Run | undefined => {
      const row = this.db.prepare("SELECT snapshot, json_extract(handle, '$.google.environmentId') AS env FROM runs LEFT JOIN cleanup USING(id) WHERE id=? AND (? IS NULL OR project=?)")
        .get(id, project ?? null, project ?? null);
      return row && { ...JSON.parse(String(row.snapshot)), ...(row.env ? { externalEnvironmentId: row.env } : {}) };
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
      if (!slugPattern.test(run.profile)) throw new StorageError();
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

export const LocalStoreLayer = (directory: string) => Layer.effectContext(Effect.gen(function*() {
  const store = yield* Effect.acquireRelease(sql(() => new LocalStore(directory)),
    store => Effect.sync(() => store.close()));
  return Context.make(ControlPlaneStore, store).pipe(Context.add(TraceBlobStore, new LocalBlobs(directory)));
}));
