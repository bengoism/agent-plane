import { environmentParams, environmentRow } from "./environment-row.ts";
import { Context, Effect, Layer } from "effect";
import postgres from "postgres";
import { StorageError } from "../errors.ts";
import type { NormalizedRunEvent } from "../contracts/index.ts";
import { ControlPlaneStore, type ProjectFilter, type CleanupHandle, type Run } from "./index.ts";

import { number, projectRow, time } from "./project-row.ts";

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

const select = "SELECT r.*, p.slug FROM agent_runs r JOIN projects p ON p.id=r.project_id";
function snapshot(r: Row): Run {
  return {
    id: String(r.id), project: String(r.slug), model: String(r.model), profile: r.profile as Run["profile"],
    harness: r.harness as Run["harness"], status: r.status as Run["status"],
    evalGroupId: r.eval_group_id as string ?? undefined, externalSessionId: r.external_session_id as string ?? undefined,
    externalEnvironmentId: (r.cleanup_handle as CleanupHandle | null)?.google?.environmentId,
    usage: { inputTokens: number(r.input_tokens), outputTokens: number(r.output_tokens),
      cachedInputTokens: number(r.cached_input_tokens), cacheWriteInputTokens: number(r.cache_write_input_tokens),
      costUsdNanos: number(r.cost_nanodollars) },
    traceBlobKey: String(r.trace_blob_key), metadata: r.metadata_json as Run["metadata"],
    monthBaseNanos: number(r.month_base_nanodollars) || undefined,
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
  const projects = ({ slug, digest, includeReservations }: ProjectFilter = {}) => admin(async q => {
    const rows = await q(`SELECT p.id,p.slug,p.name,p.status,p.default_profile,p.api_key_prefix,
        p.mcp_urls,p.webhook_url,p.provider_flags,p.monthly_budget_nanodollars,p.created_at,p.updated_at,p.revision,
        encode(p.api_key_hash,'hex') AS digest,encode(p.webhook_secret_enc,'hex') AS hook,
        encode(p.provider_keys_enc,'hex') AS keys_enc,
        (SELECT coalesce(sum(CASE WHEN $3::boolean AND status='running'
          THEN greatest(cost_nanodollars,max_usd_nanodollars) ELSE cost_nanodollars END - month_base_nanodollars),0) FROM agent_runs WHERE project_id=p.id
          AND started_at >= date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          AND started_at < (date_trunc('month',now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC') AS spend
      FROM projects p WHERE ($1::text IS NULL OR slug=$1)
        AND ($2::text IS NULL OR api_key_hash=decode($2,'hex')) ORDER BY slug`,
      [slug ?? null, digest?.toString("hex") ?? null, includeReservations ? "true" : "false"]);
    return rows.map(projectRow);
  }).pipe(Effect.tap(rows => Effect.sync(() => {
    for (const { slug, id } of rows) {
      // Never silently rebind live jobs to a different tenant.
      if (ids.has(slug) && ids.get(slug) !== id) throw new StorageError();
      ids.set(slug, id);
    }
  })));
  yield* projects();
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
    environments: (project, slug) => scoped(project, async q =>
      (await q("SELECT * FROM environments WHERE ($1::text IS NULL OR slug=$1) ORDER BY slug", [slug ?? null])).map(environmentRow)),
    createEnvironment: value => admin(async q => {
      const [row] = await q(`INSERT INTO environments(slug,name,image_ref,egress_mode,allowed_hosts,resource_tier,enabled,allow_shell)
        VALUES ($1,$2,$3,$4,$5::text::jsonb,$6,$7::int::boolean,$8::int::boolean) ON CONFLICT(slug) DO NOTHING RETURNING *`,
        environmentParams(value.slug, value));
      return row && environmentRow(row);
    }),
    patchEnvironment: (slug, value) => admin(async q => {
      const [row] = await q(`UPDATE environments SET name=coalesce($2,name),image_ref=coalesce($3,image_ref),
        egress_mode=coalesce($4,egress_mode),allowed_hosts=coalesce($5::text::jsonb,allowed_hosts),
        resource_tier=coalesce($6,resource_tier),enabled=coalesce($7::int::boolean,enabled),
        allow_shell=coalesce($8::int::boolean,allow_shell),updated_at=now()
        WHERE slug=$1 RETURNING *`, environmentParams(slug, value));
      return row && environmentRow(row);
    }),
    projects,
    saveProject: p => admin(async q => {
      const args = [p.id, p.slug, p.name, p.defaultProfile, p.apiKeyHash.toString("hex"), p.apiKeyPrefix,
        JSON.stringify(p.mcpUrls), p.webhookUrl, p.webhookSecretEnc?.toString("hex") ?? null,
        p.providerKeysEnc?.toString("hex") ?? null, JSON.stringify(p.providers), p.monthlyBudgetNanos, p.status];
      const rows = p.revision === 0
        ? await q(`INSERT INTO projects(id,slug,name,default_profile,api_key_hash,api_key_prefix,mcp_urls,
            webhook_url,webhook_secret_enc,provider_keys_enc,provider_flags,monthly_budget_nanodollars,status)
          VALUES ($1,$2,$3,$4,decode($5,'hex'),$6,$7::text::jsonb,$8,decode($9,'hex'),decode($10,'hex'),
            $11::text::jsonb,$12,$13) ON CONFLICT DO NOTHING RETURNING id`, args)
        : await q(`UPDATE projects SET name=$3,default_profile=$4,api_key_hash=decode($5,'hex'),api_key_prefix=$6,
            mcp_urls=$7::text::jsonb,webhook_url=$8,webhook_secret_enc=decode($9,'hex'),provider_keys_enc=decode($10,'hex'),
            provider_flags=$11::text::jsonb,monthly_budget_nanodollars=$12,status=$13,updated_at=now(),revision=revision+1
          WHERE id=$1 AND slug=$2 AND revision=$14 RETURNING id`, [...args, p.revision]);
      return rows.length === 1;
    }),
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
      WHERE ($1::text IS NULL OR project_id=$1) AND ($2::text IS NULL OR r.status=$2)
        AND ($3::text IS NULL OR harness=$3) AND ($4::text IS NULL OR eval_group_id=$4)
      ORDER BY r.created_at DESC,r.id LIMIT $5`, [id, filters.status ?? null, filters.harness ?? null,
        filters.evalGroupId ?? null, filters.limit ?? null])).map(snapshot)),
    append: (r, event) => scoped(r.project, async (q, id) => {
      if (event.runId !== r.id || event.seq !== r.lastSeq) throw new StorageError();
      const u = r.usage;
      const rows = await q(`UPDATE agent_runs SET status=$3, external_session_id=$4, input_tokens=$5,
        cached_input_tokens=$6, cache_write_input_tokens=$7, output_tokens=$8, cost_nanodollars=$9,
        max_usd_nanodollars=$10, error_message=$11, started_at=$12, completed_at=$13, duration_ms=$14,
        last_seq=$15, tool_calls=$16, final_text=$17, month_base_nanodollars=$18
        WHERE id=$1 AND project_id=$2 AND last_seq=$15::bigint-1 RETURNING id`,
        [r.id, id, r.status, r.externalSessionId ?? null, u.inputTokens, u.cachedInputTokens,
          u.cacheWriteInputTokens, u.outputTokens, u.costUsdNanos, r.maxUsdNanos, r.errorMessage ?? null,
          r.startedAt, r.completedAt ?? null, r.durationMs, r.lastSeq, r.toolCalls, r.finalText ?? null, r.monthBaseNanos ?? 0]);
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
    handles: project => scoped(project, async (q, id) => (await q(`SELECT cleanup_handle FROM agent_runs
      WHERE cleanup_handle IS NOT NULL AND ($1::text IS NULL OR project_id=$1)`, [id]))
      .map(row => row.cleanup_handle as CleanupHandle)),
  };
  return Context.make(ControlPlaneStore, store);
}));
