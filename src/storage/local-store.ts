import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NormalizedRunEvent } from "../contracts/index.ts";
import type { CleanupHandle, ControlPlaneStore, Filters, Run, TraceBlobStore } from "./index.ts";

export class LocalStore implements ControlPlaneStore {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "plane.sqlite"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, project TEXT, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS cleanup(id TEXT PRIMARY KEY REFERENCES runs(id), handle TEXT);
      CREATE INDEX IF NOT EXISTS tenant ON runs(project);
      CREATE TABLE IF NOT EXISTS events(id TEXT REFERENCES runs(id), seq INTEGER, payload TEXT, PRIMARY KEY(id,seq));
    `);
  }
  close() { this.db.close(); }

  async saveHandle(handle: CleanupHandle) {
    this.db.prepare("INSERT INTO cleanup VALUES (?,?) ON CONFLICT(id) DO UPDATE SET handle=excluded.handle").run(handle.runId, JSON.stringify(handle));
  }

  async handles(): Promise<CleanupHandle[]> {
    return this.db.prepare("SELECT handle FROM cleanup").all().map(row => JSON.parse(String(row.handle)));
  }

  async removeHandle(id: string) {
    this.db.prepare("DELETE FROM cleanup WHERE id=?").run(id);
  }

  async create(run: Run) {
    this.db.prepare("INSERT INTO runs VALUES (?,?,?)").run(run.id, run.project, JSON.stringify(run));
  }

  async get(id: string, project?: string): Promise<Run | undefined> {
    const row = this.db.prepare("SELECT snapshot FROM runs WHERE id=? AND (? IS NULL OR project=?)")
      .get(id, project ?? null, project ?? null);
    return row && JSON.parse(String(row.snapshot));
  }

  async list(filters: Filters): Promise<Run[]> {
    const keys = ["project", "status", "harness", "evalGroupId"] as const;
    const active = keys.filter(k => filters[k] !== undefined);
    const where = active.map(k => k === "project" ? "project=?" : `json_extract(snapshot,'$.${k}')=?`);
    return this.db.prepare(`SELECT snapshot FROM runs WHERE ${where.join(" AND ") || "1"} ORDER BY rowid DESC LIMIT ?`)
      .all(...active.map(k => filters[k]!), filters.limit ?? -1).map(row => JSON.parse(String(row.snapshot)));
  }

  async append(run: Run, event: NormalizedRunEvent) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO events VALUES (?,?,?)").run(run.id, event.seq, JSON.stringify(event));
      this.db.prepare("UPDATE runs SET snapshot=? WHERE id=?").run(JSON.stringify(run), run.id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async events(id: string, after: number): Promise<NormalizedRunEvent[]> {
    return this.db.prepare("SELECT payload FROM events WHERE id=? AND seq>? ORDER BY seq LIMIT 200")
      .all(id, after).map(row => JSON.parse(String(row.payload)));
  }
}

export class LocalBlobs implements TraceBlobStore {
  private directory: string;
  constructor(directory: string) { this.directory = directory; }

  private path(key: string) {
    if (!/^[\w-]+\/[\w-]+\/raw\.ndjson\.gz$/.test(key)) throw new Error("Invalid key");
    return join(this.directory, key);
  }
  async put(key: string, gzip: Uint8Array) {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path + ".tmp", gzip, { mode: 0o600 });
    await rename(path + ".tmp", path);
  }
  async get(key: string) {
    try { return await readFile(this.path(key)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}
