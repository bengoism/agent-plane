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
# Use a private secret store to keep these stable across restarts.
export ADMIN_TOKEN="$(openssl rand -hex 32)"
export ENCRYPTION_KEY="$(openssl rand -base64 32)"
npm run dev
```

Open [Run Inspector](http://127.0.0.1:8787/ui) with Basic auth, user `admin`
and `ADMIN_TOKEN` as password. Keep this token private. It grants access to
every project and run. The server binds to loopback and uses SQLite and gzipped
traces under `.agent-plane/`. Override the directory with `AGENT_PLANE_DIR`
and the port with `PORT`. Tests use simulated providers.

### Provision a project

Choose **Projects → New project** or use the admin API below. The local server
creates a demo on an empty database. Rotate its API key and webhook secret to
use it. Save new credentials directly in the client's secret store. Creation and
rotation show them once. Losing the 32-byte encryption key (64 hex characters or
standard padded base64) makes encrypted project secrets unreadable.

| Admin request with `Authorization: Bearer <ADMIN_TOKEN>` | Result |
| --- | --- |
| `GET /v1/projects` | `{projects: [...]}` with masked settings, provider flags and UTC monthly spend. |
| `GET /v1/projects/:slug` | One masked project. |
| `POST /v1/projects` | 201 with `{project, apiKey, webhookSecret}`. Duplicates return 409. |
| `PATCH /v1/projects/:slug` | Updated view. Set `status` to `active` or `suspended`. |
| `POST /v1/projects/:slug/rotate-key` | `{apiKey, apiKeyPrefix}`. The old key immediately loses access. |
| `POST /v1/projects/:slug/rotate-webhook-secret` | `{webhookSecret}` for new notifications. |

Example creation body, with optional settings after the first three fields

```json
{
  "slug": "alpha",
  "name": "Alpha",
  "defaultProfile": "light-mcp",
  "monthlyBudgetUsd": 25,
  "mcpUrls": ["https://tools.example.com/mcp"]
}
```

Use a 2–49 character lowercase alphanumeric slug with optional hyphens after
the first character. The slug cannot change. Use HTTPS endpoints without
credentials, queries or fragments. The allowed MCP URLs, profile and optional
`webhookUrl` are pinned by the administrator. Pass MCP bearer tokens with
each run. Only Codex and Claude SDK accept additional MCP headers.

- Set `providerKeys.codexApiKey` or `providerKeys.anthropicApiKey` for BYOK.
  Optional platform defaults are `CODEX_API_KEY` and `ANTHROPIC_API_KEY`.
  Managed Agents also need `managedAgentId` and `managedEnvironmentId` inside
  `providerKeys` and a compatible preconfigured agent. Missing credentials
  return 422. PATCH merges provider fields. Use `null` to clear individual
  fields, the webhook URL or the monthly budget. Changing Anthropic keys,
  agents or environments closes idle hosted sessions under their original
  identity. An active managed run or pending cleanup returns 409.
- Project settings take effect without redeployment. Suspension rejects new
  runs and follow-ups with 403. Spend is attributed to the UTC month when each turn starts.
  Resuming an older run counts only the new cost. Admission reserves each active run's ceiling and caps new
  work at the remaining amount. No available balance returns 402. Actual
  usage can exceed the ceiling while a provider response is in flight.
- The API stores only a SHA-256 digest and display prefix of the client key.
  Webhook secrets and provider credentials use AES-256-GCM bound to the project
  ID and field. Never put credentials into names, URLs, prompts or metadata.
- Verify Standard Webhooks signatures over `id.timestamp.rawBody` with
  HMAC-SHA256 using the base64-decoded portion after `whsec_`. Check timestamp
  freshness and deduplicate by `webhook-id`. Delivery makes up to three
  three-second attempts. Notifications cover `budget.warning`, `budget.exceeded`,
  `run.failed` and `run.completed` (including stops). Pull the run for authoritative
  state. There is no durable delivery queue.

### Run API

Send the project API key as a Bearer token. Admin routes under `/v1/admin/`
mirror run reads, evals and cancellation with the separate admin token.

This example starts a **billable** run on a configured server.

```sh
curl -sS http://127.0.0.1:8787/v1/runs \
  -H "Authorization: Bearer $PROJECT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "harness":"codex","model":"gpt-6.3-astra",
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
  ├─ Hyperdrive → Postgres (RLS, run snapshots + ordered events)
  ├─ R2 → project/run/raw.ndjson.gz
  ├─ Anthropic Managed Agents API
  ├─ Signed webhook → isolated Node relay → validated HTTPS address
  └─ authenticated POST + NDJSON ↔ per-turn Container → Codex or Claude SDK
                                      └─ loopback proxy → configured MCP
```

Follow the [deploy checklist](docs/deploy.md) for PostgreSQL bootstrap, Cloudflare
bindings, GitHub Actions and provisioning. Keep the database private. Only the migration
owner runs `npm run db:migrate` and `npm run db:status`. Hyperdrive uses a separate
non-owner login with transaction-local role selection and a bound `app.project_id`.
Admin scope handles project lookup, cross-project inspection and recovery.

Add sorted SQL files under `migrations/` without transaction control. The runner
locks the batch, verifies SHA-256 checksums and commits schema and ledger together.
Keep applied files immutable. Run `npx wrangler deploy --dry-run --outdir dist`
with Docker running to verify the Worker and both images locally.

| Profile | Container contents and network |
| --- | --- |
| `studio-heavy` | standard-3 with Python, LibreOffice, Poppler, Chromium, Playwright and fonts. Use `process.env.CHROMIUM_PATH` as Playwright's executable path. Internet enabled. |
| `light-mcp` | standard-1 with the two runners and CA certificates. Internet disabled. [HTTPS intercepts](https://developers.cloudflare.com/containers/configuration/outbound-traffic/) allow only the selected provider and this turn's MCP origins. The proxy streams image responses including base64 JPEG. |

Webhook delivery uses a separate on-demand `standard-1` instance of the studio
image in webhook-only mode. It receives signed payloads over an authenticated
internal request and connects directly to the checked public IP using the
original TLS hostname. Allow for cold starts in delivery latency and cost.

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

For live Codex use, install Codex CLI 0.177.3 and configure its credentials. When no API key is set, the standalone runner
links the existing Codex login into a temporary home. It runs one ephemeral turn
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
