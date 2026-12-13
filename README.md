# agent-plane

Run Codex, Claude Agent SDK and Anthropic Managed Agents behind one Fetch API
and Run Inspector. Use Node with SQLite locally or Cloudflare Workers with
Postgres, R2 and a fresh container per CLI/SDK turn.

## Local control plane

Use Linux and Node 22.18+ with one server process per data directory.

```sh
npm ci
npm run typecheck
npm test
npm run dev
```

Open [Run Inspector](http://127.0.0.1:8787/ui). No database, build step or model
credentials are needed to start it. The offline tests use simulated providers.
SQLite and gzipped traces live in `.agent-plane/` by default. Override with
`AGENT_PLANE_DIR` and set `PORT` to change the loopback port.

- Set distinct, high-entropy `BENGT_API_KEY` and `ZAGA_API_KEY` values in the
  server environment to enable each client. An unset key disables client access.
  Send `Authorization: Bearer <project key>`. The server compares SHA-256 digests.
- The global inspector trusts loopback clients with an exact local Host by
  default. Keep it off shared machines and reverse proxies. Set
  `AGENT_PLANE_ADMIN_TOKEN` to require browser Basic auth (user `admin`, token
  as password) or a separate Bearer token on `/v1/admin/*`. These routes mirror
  run reads, evals and cancellation. The UI uses same-origin admin endpoints.
- Configure trusted HTTPS MCP targets as exact comma-separated URLs in
  `BENGT_MCP_URLS` or `ZAGA_MCP_URLS`. Pass fresh credentials with each new run.
  Managed MCP uses static bearer credentials in a per-run vault. Its preconfigured
  agent must have compatible toolsets. Codex and Claude SDK accept extra MCP headers through a loopback proxy.
- For Managed Agents set `ANTHROPIC_API_KEY` plus `BENGT_AGENT_ID` and
  `BENGT_ENVIRONMENT_ID` or their `ZAGA_` equivalents. Use
  `anthropic-managed` with `claude-opus-5-5`. Provision the agent and environment
  separately. For `claude-sdk`, set `ANTHROPIC_API_KEY` and choose
  `claude-opus-5-5` or `claude-sonnet-5-5`. For Codex use `CODEX_API_KEY`
  or the file-backed login described below.
- Optional per-project settings include `BENGT_WEBHOOK_URL` and
  `BENGT_WEBHOOK_SECRET` (or `ZAGA_` equivalents). Use a Standard Webhooks
  `whsec_` base64 key or a raw shared secret. A run can override the HTTPS URL.
  Every delivery signs `id.timestamp.rawBody` with HMAC-SHA256. Verify
  `webhook-signature`, timestamp freshness and deduplicate by `webhook-id`.
  Delivery makes up to three attempts with a three-second timeout each.
  Notifications carry the run ID, status and cost for `budget.warning`,
  `budget.exceeded`, `run.failed` or `run.completed` (including stops).
  Pull the run for authoritative state. There is no durable delivery queue.

### Project API

This example starts a **billable** run on a configured server.

```sh
curl -sS http://127.0.0.1:8787/v1/runs \
  -H "Authorization: Bearer $BENGT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "harness":"codex","model":"gpt-6.3-astra","profile":"studio-heavy",
    "prompt":"Reply only OK.","mcpServers":[],
    "budget":{"maxUsd":0.50,"softWarnUsd":0.40,"timeoutMs":45000},
    "evalGroupId":"brief-42","metadata":{"format":"test"}
  }'
```

| Request | Result |
| --- | --- |
| `POST /v1/runs` | 202 with `runId` and `status`. Profile defaults to the project profile. |
| `GET /v1/runs` | Filter by `status`, `harness`, `evalGroupId`, `limit` (1–999, default 100). |
| `GET /v1/runs/:id` | Status, error, metadata, active duration, usage, decimal USD and final response. |
| `POST /v1/runs/:id/messages` | Send `{"text":"…"}` after completion. Busy, stopped or expired sessions return 409. |
| `POST /v1/runs/:id/cancel` | Abort an active turn. Follow events until the terminal summary. |
| `GET /v1/runs/:id/events` | SSE with numeric IDs. Reconnect with `Last-Event-ID` to receive strictly later events. |
| `GET /v1/runs/:id/trace` | Download masked provider NDJSON in gzip format. |
| `GET /v1/evals/:evalGroupId` | Compare runs in a shared group. The UI uses the oldest run as baseline. |
| `GET /healthz` | Unauthenticated liveness. |

The server keeps follow-up context in memory for 14 days after each successful
turn. Managed turns reuse the hosted session. Ephemeral Codex and SDK turns receive the
previous prompts and masked final responses, without a shared filesystem.
Each turn gets its own timeout. The USD ceiling and event sequence span all
turns. Reopen SSE after submitting a follow-up. A restart preserves history,
marks interrupted runs failed and reconciles private vault/session cleanup
handles. It ends the local follow-up window.

The managed adapter polls ordered event pages, deduplicates by ID and meters
cumulative token snapshots. Its [provider budget](https://platform.claude.com/docs/en/managed-agents/sessions)
requires whole cents. Inspector cost is token list price, including cache writes
at 1.25× for five minutes and 2× for one hour. The provider may also count
runtime and tools toward its own limit. See [session usage](https://platform.claude.com/docs/en/managed-agents/session-observability).
Cost stops occur on observed usage and cannot undo in-flight spend.

Traces may contain sensitive business data despite credential and image
masking. Protect the local directory. Raw events buffer in memory during the
turn and flush at completion. A crash can lose that turn's raw trace.


## Cloudflare deployment

```text
Worker → ControlCoordinator (one Durable Object, shared Fetch router)
  ├─ Hyperdrive → Supabase Postgres (RLS, run snapshots + ordered events)
  ├─ R2 → project/run/raw.ndjson.gz
  ├─ Anthropic Managed Agents API
  └─ authenticated POST + NDJSON ↔ per-turn Container → Codex or Claude SDK
                                      └─ loopback proxy → configured MCP
```

1. Install with `npm ci`. Use a dedicated Supabase database. As its migration
   owner, apply `migrations/0001_init.sql` then `0002_runtime.sql` once. The
   first enables RLS, the second defines roles and policies. Create a separate
   login and set its password securely (for example with psql's `\password`).

   ```sql
   CREATE ROLE plane_backend LOGIN NOINHERIT NOBYPASSRLS;
   GRANT agent_plane_admin, agent_plane_tenant TO plane_backend;
   ```

   Use only this login for Hyperdrive. Keep the tables private to this service.
   Never give the login ownership or direct table grants. The service uses
   transaction-local role selection and a bound `app.project_id`. Admin scope
   handles project lookup, cross-project inspection and recovery.
2. Insert each project as the owner. Set immutable `id` and `slug`, `name`,
   `default_profile`, optional trusted HTTPS `webhook_url` and `api_key_hash`
   (32 raw SHA-256 bytes of a distinct random project key, hashed offline).
   The Worker refreshes the directory for authentication. Use an uncached
   [Hyperdrive Postgres connection](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/postgres-js/)
   and a private R2 bucket with an appropriate retention policy. Replace the
   Hyperdrive ID and bucket name in your deployment copy of `wrangler.jsonc`.
3. Configure Worker secrets through the dashboard or `npx wrangler secret put`.
   Use independent random `ADMIN_TOKEN` and `RUNNER_SECRET` values. Set
   `CODEX_API_KEY` and/or `ANTHROPIC_API_KEY` for the providers in use.
   Set `PROJECT_SETTINGS` to a JSON object keyed by project slug. Each entry
   needs `mcpUrls` (array of exact trusted HTTPS URLs). Include `webhookSecret`
   for signed delivery, and `agentId` and `environmentId` for Managed Agents.
   Keep the JSON in secret storage. Worker requests cannot override the project
   profile or webhook destination.
4. With Docker running, check `npm run typecheck`, `npm test` and
   `npx wrangler deploy --dry-run --outdir dist`. Review the bindings and
   container builds. For an authorized release to a Containers-enabled account,
   run `npx wrangler deploy` from the deployment copy. Check `/healthz`,
   authenticated `/ui`, and project-scoped `GET /v1/runs` before sending work.

| Profile | Container contents and network |
| --- | --- |
| `studio-heavy` | standard-3 with Python, LibreOffice, Poppler, Chromium, Playwright and fonts. Use `process.env.CHROMIUM_PATH` as Playwright's executable path. Internet enabled. |
| `light-mcp` | standard-1 with the two runners and CA certificates. Internet disabled. [HTTPS intercepts](https://developers.cloudflare.com/containers/configuration/outbound-traffic/) allow only the selected provider and this turn's MCP origins. The proxy streams image responses including base64 JPEG. |

Both images run as the unprivileged Node user. Neither adapter grants general
shell access. Installing studio software does not expose it as an agent tool.
The private runner accepts authenticated `POST /internal/runs` and
`POST /internal/runs/:id/cancel`. Never publish its port. The Worker serves
inspector assets through the authenticated router. Keep `run_worker_first` enabled.

One coordinator owns active fibers and transient prompts and credentials.
Reserve the database for one coordinator deployment. Restarts end follow-up
availability and reconcile unfinished runs on the next request. Apply memory
and traffic limits appropriate to the workload, since active traces and
compressed multi-turn trace updates are buffered in memory. Confirm egress
and provider credentials in staging before routing production traffic.

## Standalone Node runner

For live Codex use, install Codex CLI 0.177.3 and configure its credentials. The runner
links only the existing Codex login into a temporary home. It runs one ephemeral turn
in an empty directory with a read-only sandbox, shell, plugins, apps and subagents disabled.

```sh
npm run smoke:codex
```

This spends model tokens. Each of two synthetic tests gets a $0.50 stop threshold and
45 seconds. Both verify HTTP 401 without auth, one authenticated tool call, matching
tool events, usage and the exact answer. The JPEG stripe order is random and absent
from the prompt and metadata.

For a custom Codex or Claude SDK run, pipe one trusted JSON spec to `npm run --silent run:local`. The process
writes a compact summary to stdout and exclusively creates `events.ndjson` (0600) in
the current directory. Use a fresh output directory for each run. Example without MCP
(also spends model tokens) follows.

```json
{
  "runId": "demo",
  "harness": "codex",
  "model": "gpt-6.3-astra",
  "containerProfile": "light-mcp",
  "prompt": "Reply only OK.",
  "budget": { "maxUsd": 0.5, "softWarnUsd": 0.4, "timeoutMs": 45000 },
  "mcpServers": []
}
```

Populate each server's `name`, `url`, `bearerToken` and optional `headers` in memory.
Use HTTPS upstream or HTTP on 127.0.0.1. Keep secrets out of prompts and files.
Only the parent injects these credentials. The child gets a minimal environment
and private loopback URLs in a temporary 0600 config. Treat the upstream as trusted
to keep credentials out of its results. Protect the user account and event file.
Other processes with the same UID can access that user's files. Use separate OS
identities or containers before running mutually untrusted jobs.

## Metering and stops

- Each usage event is a cumulative snapshot. Divide `costUsdNanos` by 1e9 for USD.
  Total input includes cache reads and writes. The [standard list price](https://developers.openai.com/api/docs/pricing/)
  calculation assumes 30-minute Astra writes, no regional or speed surcharges and
  normalizes cache counts before charging. The CLI reports no write TTL. The generic
  Claude rate assumes five-minute writes. Both Claude adapters adjust reported
  one-hour writes. The SDK reconciles per-message counts with per-model totals
  including subagents. [Sonnet 5.5 pricing](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)
  is applied separately from Opus 5.5.
- A loopback OTLP receiver counts completed model responses while the CLI is running.
  The final JSONL turn includes multiple requests. At or below 272,000 total input
  tokens its counters determine the final cost. Above that, the runner requires
  matching per-request telemetry to avoid applying a long-context rate to a sum.
- At the first observed limit the runner shuts down MCP and sends TERM to the process
  group, escalating to KILL after 500 ms. A conservative experimental Codex token
  guard for small budgets can stop earlier, especially on cache hits. Usage arrives
  after a response. An in-flight request can exceed the threshold, and interrupted
  summaries can only count reported tokens. A guaranteed invoice ceiling requires
  provider-side enforcement.
