import { Context, Effect, Layer } from "effect";
import postgres from "postgres";
import { StorageError } from "../errors.ts";
import type { NormalizedRunEvent } from "../contracts/index.ts";
import { ControlPlaneStore, type CleanupHandle, type Run } from "./index.ts";

type Param = string | number | null;
type Row = Record<string, unknown>;
export type Query = (text: string, params?: Param[]) => Promise<Row[]>;
export type Transaction = <A>(work: (query: Query) => Promise<A>) => Effect.Effect<A, StorageError>;

// A Hyperdrive connection belongs to one I/O context. No socket survives the transaction.
function hyperdrive(url: string): Transaction {
  return work => Effect.scoped(Effect.gen(function*() {
    const client = yield* Effect.acquireRelease(
      Effect.try({ try: () => postgres(url, { max: 1, connect_timeout: 10, onnotice() {} }), catch: () => new StorageError() }),
      sql => Effect.promise(() => sql.end({ timeout: 1 })));
    return yield* Effect.tryPromise({
      try: async signal => {
        // Only static SQL below. Values always use protocol parameters, including the GUC.
        const result = await client.begin(async tx => ({
          value: await work(async (sql, args = []) =>
            await tx.unsafe<Row[]>(sql, args, { prepare: true, simple: false }).signal(signal)),
        })).signal(signal);
        return result.value;
      },
      catch: () => new StorageError(),
    });
  }));
}

export interface ProjectRecord {
  id: string;
  slug: string;
  defaultProfile: Run["profile"];
  apiKeyHash: Buffer;
  webhookUrl?: string;
}

export const ProjectDirectory = Context.Service<Effect.Effect<readonly ProjectRecord[], StorageError>>("agent-plane/ProjectDirectory");

const select = "SELECT r.*, p.slug FROM agent_runs r JOIN projects p ON p.id=r.project_id";
const time = (value: unknown) => new Date(String(value instanceof Date ? value.toISOString() : value)).toISOString();
function number(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new StorageError();
  return n;
}
function snapshot(r: Row): Run {
  return {
    id: String(r.id), project: String(r.slug), model: String(r.model), profile: r.profile as Run["profile"],
    harness: r.harness as Run["harness"], status: r.status as Run["status"],
    evalGroupId: r.eval_group_id as string ?? undefined, externalSessionId: r.external_session_id as string ?? undefined,
    usage: { inputTokens: number(r.input_tokens), outputTokens: number(r.output_tokens),
      cachedInputTokens: number(r.cached_input_tokens), cacheWriteInputTokens: number(r.cache_write_input_tokens),
      costUsdNanos: number(r.cost_nanodollars) },
    traceBlobKey: String(r.trace_blob_key), metadata: r.metadata_json as Run["metadata"],
    maxUsdNanos: number(r.max_usd_nanodollars), errorMessage: r.error_message as string ?? undefined,
    createdAt: time(r.created_at), startedAt: time(r.started_at), completedAt: r.completed_at ? time(r.completed_at) : undefined,
    durationMs: number(r.duration_ms), lastSeq: number(r.last_seq), toolCalls: number(r.tool_calls),
    finalText: r.final_text as string ?? undefined,
  };
}

export const PgStoreLayer = (source: string | Transaction) => Layer.effectContext(Effect.gen(function*() {
  const transaction = typeof source === "string" ? hyperdrive(source) : source;
  const admin = <A>(work: (q: Query) => Promise<A>) => transaction(async q => {
    await q("SET LOCAL ROLE agent_plane_admin");
    return work(q);
  });
  const ids = new Map<string, string>();
  const projects = admin(async q => (await q(`SELECT id, slug, default_profile, webhook_url,
      encode(api_key_hash,'hex') AS digest FROM projects ORDER BY slug`)).map((r): ProjectRecord => ({
    id: String(r.id), slug: String(r.slug), defaultProfile: r.default_profile as Run["profile"],
    apiKeyHash: Buffer.from(String(r.digest), "hex"), webhookUrl: r.webhook_url as string ?? undefined,
  }))).pipe(Effect.tap(rows => Effect.sync(() => {
    for (const { slug, id } of rows) {
      // Never silently rebind live jobs to a different tenant.
      if (ids.has(slug) && ids.get(slug) !== id) throw new StorageError();
      ids.set(slug, id);
    }
  })));
  yield* projects;
  function scoped<A>(project: string | undefined, work: (q: Query, id: string | null) => Promise<A>) {
    if (project === undefined) return admin(q => work(q, null));
    const id = ids.get(project) ?? "";
    return transaction(async q => {
      await q("SET LOCAL ROLE agent_plane_tenant");
      // Parameterized equivalent of SET LOCAL app.project_id.
      await q("SELECT set_config('app.project_id',$1,true)", [id]);
      return work(q, id);
    });
  }
  const handle = (runId: string, project: string | undefined, value: CleanupHandle | null) =>
    scoped(project, async (q, id) => {
      const rows = await q(`UPDATE agent_runs SET cleanup_handle=$1::text::jsonb
        WHERE id=$2 AND ($3::text IS NULL OR project_id=$3) RETURNING id`,
        [value ? JSON.stringify(value) : null, runId, id]);
      if (!rows.length) throw new StorageError();
    });
  const store: ControlPlaneStore = {
    create: run => scoped(run.project, async (q, id) => {
      await q(`INSERT INTO agent_runs(id,project_id,harness,model,profile,status,eval_group_id,
        max_usd_nanodollars,trace_blob_key,metadata_json,started_at,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text::jsonb,$11,$12)`,
        [run.id, id, run.harness, run.model, run.profile, run.status, run.evalGroupId ?? null,
          run.maxUsdNanos, run.traceBlobKey, JSON.stringify(run.metadata), run.startedAt, run.createdAt]);
    }),
    get: (runId, project) => scoped(project, async (q, id) => {
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(runId)) return;
      const [row] = await q(select + " WHERE r.id=$1 AND ($2::text IS NULL OR r.project_id=$2)", [runId, id]);
      return row && snapshot(row);
    }),
    list: filters => scoped(filters.project, async (q, id) => (await q(select + `
      WHERE ($1::text IS NULL OR project_id=$1) AND ($2::text IS NULL OR status=$2)
        AND ($3::text IS NULL OR harness=$3) AND ($4::text IS NULL OR eval_group_id=$4)
      ORDER BY r.created_at DESC,r.id LIMIT $5`, [id, filters.status ?? null, filters.harness ?? null,
        filters.evalGroupId ?? null, filters.limit ?? null])).map(snapshot)),
    append: (r, event) => scoped(r.project, async (q, id) => {
      if (event.runId !== r.id || event.seq !== r.lastSeq) throw new StorageError();
      const u = r.usage;
      const rows = await q(`UPDATE agent_runs SET status=$3, external_session_id=$4, input_tokens=$5,
        cached_input_tokens=$6, cache_write_input_tokens=$7, output_tokens=$8, cost_nanodollars=$9,
        max_usd_nanodollars=$10, error_message=$11, started_at=$12, completed_at=$13, duration_ms=$14,
        last_seq=$15, tool_calls=$16, final_text=$17
        WHERE id=$1 AND project_id=$2 AND last_seq=$15::bigint-1 RETURNING id`,
        [r.id, id, r.status, r.externalSessionId ?? null, u.inputTokens, u.cachedInputTokens,
          u.cacheWriteInputTokens, u.outputTokens, u.costUsdNanos, r.maxUsdNanos, r.errorMessage ?? null,
          r.startedAt, r.completedAt ?? null, r.durationMs, r.lastSeq, r.toolCalls, r.finalText ?? null]);
      if (!rows.length) throw new StorageError();
      await q(`INSERT INTO agent_run_events(run_id,seq,ts,type,payload_json)
        VALUES ($1,$2,$3,$4,$5::text::jsonb)`, [r.id, event.seq, event.ts, event.type, JSON.stringify(event)]);
    }),
    events: (runId, after, project) => scoped(project, async (q, id) => (await q(`
      SELECT payload_json FROM agent_run_events e JOIN agent_runs r ON r.id=e.run_id
      WHERE run_id=$1 AND seq>$2 AND ($3::text IS NULL OR project_id=$3) ORDER BY seq LIMIT 200`,
      [runId, after, id])).map(row => row.payload_json as NormalizedRunEvent)),
    saveHandle: (h, project) => handle(h.runId, project, h),
    removeHandle: (runId, project) => handle(runId, project, null),
    handles: () => admin(async q => (await q("SELECT cleanup_handle FROM agent_runs WHERE cleanup_handle IS NOT NULL"))
      .map(row => row.cleanup_handle as CleanupHandle)),
  };
  return Context.make(ControlPlaneStore, store).pipe(Context.add(ProjectDirectory, projects));
}));
