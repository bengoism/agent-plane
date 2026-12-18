# Architecture and API reference

A **project** owns credentials, allowed endpoints and a monthly budget.
A **run** belongs to one project and spans one or more **turns**. Each turn
starts with a prompt and ends with a summary. An eval group compares runs.

[Local setup](#local-control-plane) · [Projects](#provision-a-project) ·
[Run API](#run-api) · [Lifecycle](#run-lifecycle) · [Cloudflare](#cloudflare-deployment) ·
[Self-hosting](#self-hosting-outside-cloudflare) · [Standalone runner](#standalone-node-runner)

## Effect v4 layers

[Node HTTP](../src/server/http.ts) and the [Worker](../src/worker/index.ts)
both call [createFetchHandler](../src/server/fetch.ts). It builds a
`ManagedRuntime` around `ControlPlane.layer(options)`, supplies storage and
webhooks with `Layer.provideMerge` and runs recovery before serving requests.
Each turn gets a scoped `Harness` implementation.

| Service | Node development server | Cloudflare |
| --- | --- | --- |
| [ControlPlane](../src/server/control-plane.ts) | One process | One named `ControlCoordinator` Durable Object |
| [ControlPlaneStore](../src/storage/index.ts) | `LocalStoreLayer` → SQLite | `PgStoreLayer` → Hyperdrive → PostgreSQL |
| [TraceBlobStore](../src/storage/index.ts) | `LocalStoreLayer` → local gzip files | `R2BlobStoreLayer` → private bucket |
| [WebhookDispatcher](../src/server/dispatcher.ts) | `NodeWebhooks` | `workerWebhooks` → isolated Node relay |
| [Harness](../src/runner/harness.ts) for Codex, Antigravity CLI and Claude SDK | [Node registry](../src/runner/registry.ts) | `CloudflareContainerHarnessLayer` → Node registry in a fresh container |
| Hosted agents | `AnthropicManagedHarnessAdapter.layer`, `OpenAIManagedHarnessAdapter.layer` or `GoogleManagedHarnessAdapter.layer` → hosted API | Same adapter and API |

The router uses Web Fetch requests and responses. The core also uses Node
APIs such as crypto and zlib. The Worker enables `nodejs_compat` and keeps
the SDK and subprocess imports in the Node images.

## Coordinator limits

Each coordinator accepts up to four active turns (`MAX_ACTIVE_TURNS`),
two per project (`MAX_PROJECT_TURNS`), and 16 open event streams
(`MAX_SSE_STREAMS`, including Inspector streams). Set positive decimal
integers in the Node environment, Compose environment file or Worker vars.
Starts, follow-ups and stream requests return HTTP 429 at capacity.
Wait for a slot before retrying.

Raw traces are capped at 256 KiB per record and 2 MiB per turn in UTF-8.
R2 keeps at most 4 MiB uncompressed per run. A complete
`{"truncated":true}` record marks omitted data. Oversized legacy objects
can be replaced with just the marker. Normalized events and usage continue.

## Local control plane

Use Linux and Node 22.18+ with one server process per data directory.
Generate credentials only for a new database. For an existing directory,
load the original secrets before starting the server.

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

Only the first three fields are required in this example.

```json
{
  "slug": "alpha",
  "name": "Alpha",
  "defaultProfile": "minimal",
  "monthlyBudgetUsd": 25,
  "mcpUrls": ["https://tools.example.com/mcp"]
}
```

Use a 2–49 character lowercase alphanumeric slug with optional hyphens after
the first character. The slug cannot change. Use HTTPS endpoints without
credentials, queries or fragments. The allowed MCP URLs, profile and optional
`webhookUrl` are pinned by the administrator. Pass MCP bearer tokens with
each run. Only Codex, Antigravity CLI and Claude SDK accept additional MCP headers.

- Set `providerKeys.openaiApiKey`, `providerKeys.geminiApiKey`, `providerKeys.codexApiKey` or `providerKeys.anthropicApiKey` for BYOK.
  Optional platform defaults are `OPENAI_MANAGED_API_KEY`, `GOOGLE_MANAGED_API_KEY`, `GEMINI_API_KEY`, `CODEX_API_KEY` and `ANTHROPIC_API_KEY`.
  Anthropic Managed Agents also need `managedAgentId` and `managedEnvironmentId` inside
  `providerKeys` and a compatible preconfigured agent. Missing credentials
  return 422. PATCH merges provider fields. Use `null` to clear individual
  fields, the webhook URL or the monthly budget. Changing OpenAI managed, Gemini or Anthropic keys,
  agents or environments closes affected idle hosted sessions under their original
  identity. An active managed run or pending cleanup returns 409.
- Project settings take effect without redeployment. Suspension rejects new
  runs and follow-ups with 403. Each turn counts toward its starting UTC
  month. Resuming an older run counts only the new cost. Admission reserves
  each active run's ceiling and caps new work at the remaining amount. No
  available balance returns 402. In-flight usage can exceed the ceiling.
- The API stores only a SHA-256 digest and display prefix of the client key.
  Webhook secrets and provider credentials use AES-256-GCM bound to the project
  ID and field. Never put credentials into names, URLs, prompts or metadata.

### Signed webhooks

Verify the Standard Webhooks `webhook-signature` value (`v1,<base64>`) with
HMAC-SHA256 over `id.timestamp.rawBody`. Use the `webhook-id` and
`webhook-timestamp` headers, the exact body bytes and the base64-decoded
portion after `whsec_` as the key. Check timestamp freshness and deduplicate
by ID. The dispatcher checks the current URL and signing secret before delivery.

Expect `budget.warning`, `budget.exceeded`, `run.failed` and `run.completed`
(including stops). A delivery keeps the same ID and pinned destination across
up to three attempts. Each outbound request has three seconds. The Worker
allows 40 seconds per relay attempt including cold start. There is no durable
delivery queue. Fetch the run for authoritative state.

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

Use `application/json` for JSON bodies (up to 512,000 bytes). The strict
[contracts](../src/contracts/index.ts) reject extra fields. Supply positive
USD amounts with nanodollar precision, `softWarnUsd <= maxUsd` and a positive
integer timeout in milliseconds. Use up to 16 MCP servers with unique names
and up to eight extra headers each. Names and eval group IDs take 1–80 ASCII
letters, digits, underscores or hyphens. Admin lists can also filter by
`project`. Use distinct eval IDs across projects to keep admin comparisons separate.

| Harness | Accepted models |
| --- | --- |
| `codex` | `gpt-6.3-astra` |
| `agy` | `gemini-4-hydrogen-low`, `gemini-4-hydrogen-medium`, `gemini-4-hydrogen-high`, `gemini-4-hydrogen-xhigh` |
| `agy` | `gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh` |
| `agy` | `gemini-4-carbon-low`, `gemini-4-carbon-medium`, `gemini-4-carbon-high` |
| `claude-sdk` | `claude-opus-5-5`, `claude-sonnet-5-5` |
| `openai-managed` | `gpt-6.3-astra` |
| `google-managed` | `gemini-4-hydrogen` (default), `gemini-4-neon`, `gemini-4-carbon` |
| `anthropic-managed` | `claude-opus-5-5` with a whole-cent ceiling |

In the [event stream](../src/contracts/stream.ts), a `parentCallId` links
a tool, thought, reply or nested agent to its owning `subagent.started`
within the turn. Only unscoped replies update `finalText`. Older turns
without thread metadata use time windows in the inspector.

A background agent's `tool.completed` acknowledges launch. Its
`subagent.completed` reports the thread duration, outcome and observed
usage when available. Thread costs can be partial and are already included
in the run totals. Use cumulative `usage` events for budget tracking.

## Run lifecycle

1. **Authenticate and admit.** The router hashes the project token, looks
   up the project and validates the request. The coordinator resolves credentials
   and validates the webhook destination. A per-project semaphore serializes
   admissions and project updates. Inside it, the coordinator rechecks the
   key, revision, suspension and [available budget](metering.md#monthly-budgets).
   It persists the reservation before releasing the gate. Turns can run concurrently.
2. **Execute and record.** A child fiber runs the harness. A single writer
   drains ordered events and atomically appends each event with its run
   snapshot. SSE reads the durable sequence in batches of up to 200, even
   while live. Reconnecting with a cursor ahead of the run returns 400.
3. **Stop and finalize.** Cancellation interrupts the harness. Its parent
   waits for cleanup and late usage, saves the trace, queues the terminal
   events and waits for the writer before sending final notifications.
   A timeout gives status `failed` and outcome `timeout`. A budget stop gives
   status `budget_exceeded` and outcome `budget.exceeded`. A trace write
   failure fails the turn.
4. **Continue.** The coordinator keeps the 64 most recently completed sessions
   in memory for up to 24 hours after each turn. It encrypts the prompt and
   MCP configuration, drops turn credentials and resolves current provider
   keys on follow-up. Eviction ends follow-up access and closes hosted sessions.
   Codex, agy and SDK receive prior prompts and masked final responses in a fresh
   working directory. Managed turns reuse the hosted session. Each turn gets
   a fresh timeout. The USD ceiling and event sequence span all turns.
   Reopen SSE after submitting a follow-up.

### OpenAI managed runs

The [adapter](../src/runner/openai-managed-adapter.ts) uses the
[Agents API](https://developers.openai.com/api/reference/resources/beta/subresources/agents)
with bearer authentication and `OpenAI-Beta: agents=v1`. No local SDK,
subprocess or separate Responses API container is involved.

```text
POST /v1/agents/sessions   (stream, input, inline agent, environment, spend_control)
  agent.session.created → persist session.id
  agent.session.turn.item.added / done → tool events and masked assistant text
  root turn.completed / failed / cancelled → usage and outcome
POST /v1/agents/sessions/{id}/events   (input.message or input.cancel)
GET  /v1/agents/sessions/{id}/events   (live SSE)
DELETE /v1/agents/sessions/{id}        (session and hosted environment)
```

The coordinator saves a random metadata selector before creation. It never
replays a create or prompt. On follow-up it updates the total session limit
and submits only the new message. On [reconnect](https://developers.openai.com/api/docs/guides/agents-api/sessions/events#how-to-recover-a-disconnected-stream)
the adapter opens the stream, checks saved root turns and rebuilds completed
output from paginated turn items. Tool transitions deduplicate by item ID.
A closed stream alone cannot complete a turn. Approval requests fail closed.

With a dedicated `OPENAI_API_KEY`, run `node scripts/smoke-openai-managed.ts`
to check access and metadata filtering. Set `OPENAI_SMOKE_SESSION_ID` to
check usage on an existing test session instead. Both probes issue only GET
requests and submit no billable work. Live generation requires a separate
budget decision. See [security](../SECURITY.md#openai-managed-agents).

### Google managed runs

Apply PostgreSQL migration 0007 before using `google-managed`. Configure a
project-specific `providerKeys.geminiApiKey` or a dedicated platform
`GOOGLE_MANAGED_API_KEY` from a separate Google Cloud project. Only a
coordinator without an `agy` adapter can fall back to `GEMINI_API_KEY`.
Select the harness in Run Inspector on a shell-enabled project.
The API also accepts shell-disabled runs with at least one approved MCP server.
Use lowercase names matching `^[a-z0-9_-]+$`, Streamable HTTP over HTTPS and
a bearer token. Empty tool lists, SSE transport and extra headers return 422.
Changing shell policy requires a fresh run.

The [adapter](../src/runner/google-managed-adapter.ts) calls
[Antigravity](https://aistudio.google.com/docs/antigravity-agent) directly
from the coordinator. It uses the project environment for shell and network
policy. Google supplies its own sandbox, image and compute resources. Each
follow-up sends the new prompt, previous interaction ID, environment ID,
network rules, tools and system instruction. The inspector shows the current
interaction and the environment while its cleanup handle exists.

The SSE reader resumes a dropped stream by interaction ID. It commits each
step index once, buffers up to 256 Ki characters of text and summaries for
masking, and fails closed on frames over 1 Mi characters. Traces contain
normalized events without raw provider headers, signatures or tool payloads.
See [Google data handling](../SECURITY.md#google-managed-agents).

### Recovery and traces

Use **one coordinator per database**. Admission gates, active fibers, expiry
timers and follow-up state live in memory. On graceful shutdown the coordinator
stops active work, drains pending fibers and releases hosted sessions before
storage closes. A restart ends follow-up availability even for completed runs.

At startup (on the next request for a cold Worker), recovery uses private
cleanup handles to retry hosted session interruption, archival and vault
deletion. Failed cleanup leaves the handle for retry. Recovery marks remaining
`running` snapshots failed and appends terminal events. Stored history survives.
Recovery never replays prompts.

Masked raw events buffer in memory during the turn and flush as gzipped
NDJSON to `<project>/<runId>/raw.ndjson.gz`. A crash can lose the current
turn's raw trace. Size memory and traffic limits for active traces and
compressed multi-turn updates. Protect the database, local directory and
bucket. Traces can contain sensitive business data despite masking.

### Loopback MCP proxy

For each Codex, agy or SDK turn the [Node proxy](../src/runner/mcp-proxy.ts)
creates a random path per server on loopback. It checks the Host and path,
rejects Origin headers and accepts only GET, POST and DELETE. It forwards
selected protocol headers, adds configured headers and injects the bearer
token in memory for the fixed upstream. It streams responses, including
base64 JPEGs, without following redirects or forwarding cookies or Location.

Codex reads private proxy and meter URLs from a temporary `0600` config.
Antigravity CLI reads proxy URLs from the turn's private
`.gemini/config/mcp_config.json` and gets one user message on stdin.
Claude SDK receives its proxy URLs at initialization. Treat those URLs as
credentials. The runner revokes proxy access before stopping the harness.
Hosted agents receive MCP bearer tokens through an Anthropic vault, temporary Google credentials or encrypted OpenAI session credentials.
See the [security model](../SECURITY.md) for provider keys and trust boundaries.

## Cloudflare deployment

```text
Worker → ControlCoordinator (one Durable Object, shared Fetch router)
  ├─ Hyperdrive → Postgres (RLS, run snapshots + ordered events)
  ├─ R2 → project/run/raw.ndjson.gz
  ├─ Anthropic Managed Agents API
  ├─ Gemini Interactions API
  ├─ Signed webhook → isolated Node relay → validated HTTPS address
  └─ authenticated POST + NDJSON ↔ per-turn Container → Codex, Antigravity CLI or Claude SDK
                                      └─ loopback proxy → configured MCP
```

The Worker routes all requests to the object named `control`. For a 202
response it registers `app.idle()` with `waitUntil`. The Worker serves
Inspector assets through the authenticated router. Keep `run_worker_first` enabled.
Follow the [deployment checklist](deploy.md) for bindings, migrations,
GitHub Actions and project provisioning. Verify egress and provider credentials
in staging before routing production traffic.

### PostgreSQL roles and row-level security

Keep PostgreSQL private. Only the migration owner runs `npm run db:migrate`
and `npm run db:status`. Bootstrap creates a separate non-owner runtime login,
`plane_backend LOGIN NOINHERIT NOBYPASSRLS`, with membership in two roles.
[PgStoreLayer](../src/storage/pg-store.ts) selects a role inside each transaction.

- `SET LOCAL ROLE agent_plane_tenant` plus parameterized
  `set_config('app.project_id', $1, true)` binds the internal project ID.
  Native PostgreSQL RLS restricts projects and runs to that ID. Event policies
  require a visible parent run for reads and inserts.
- `SET LOCAL ROLE agent_plane_admin` supports project lookup and provisioning,
  cross-project inspection and recovery. Keep the runtime login private since
  it can select this role. Clients authenticate through the HTTP API.

### Per-turn containers

The [environment catalog](environments.md) separates image, resource tier and
HTTPS policy. Admins can read, insert and update rows. Tenant RLS exposes
only enabled environments for reading. At admission the coordinator checks
the project default against the catalog and configured backend, then passes
the current policy to the runner Durable Object. A single class selects
`minimal`, `dev` or `browser-office` by image reference. All start with direct Internet access
disabled. HTTPS interception checks each origin against the turn policy.

Webhook delivery uses a separate on-demand `standard-1` instance of the minimal
image in webhook-only mode. It receives signed payloads over an authenticated
internal request and connects directly to the checked public IP using the
original TLS hostname. Allow for cold starts in delivery latency and cost.

All images run as the unprivileged Node user. The control plane copies
[environment shell access](environments.md#shell-access) into the internal
run contract on each turn.
The private runner accepts authenticated `POST /internal/runs` and
`POST /internal/runs/:id/cancel`. Never publish its port.

The Cloudflare adapter names each instance with a run ID and fresh UUID,
so late cancellation cannot target a later turn. It waits for `GET /healthz`
before forwarding work. These network policies apply to Cloudflare Containers.
Local `npm run dev` runs the adapters directly on the host.

## Self-hosting outside Cloudflare

Follow the [Docker Compose guide](self-host.md) for a single-host setup.

```text
127.0.0.1:8787 → Node HTTP → shared Fetch router
  ├─ PgStoreLayer → PostgreSQL with row-level security
  ├─ DiskBlobStoreLayer → traces volume
  ├─ NodeWebhooks → validated HTTPS address
  ├─ Anthropic Managed Agents API
  ├─ Gemini Interactions API
  └─ HttpContainerHarnessLayer → RUNNER_ENVIRONMENTS[project.defaultProfile]
```

The [Node entry point](../src/server/self-host.ts) runs one coordinator per
database. [Bootstrap](../scripts/bootstrap.ts) uses the migration owner and
leaves application traffic to `plane_backend`. Only the control plane mounts
the [disk trace store](../src/storage/disk-store.ts). For private object storage,
implement the [Bucket interface](../src/storage/r2-store.ts) against S3 or MinIO
and substitute `R2BlobStoreLayer(bucket)` for the disk layer.

The [shared HTTP adapter](../src/runner/http-container-harness.ts) uses the
same bearer-authenticated POST, provider key header, NDJSON frames, deadline
and cancel path in both deployments. Compose keeps the runners alive and
pairs each launch and cancellation with a fresh `x-runner-turn` header.
Follow-ups reuse the run ID. A delayed cancellation can only interrupt
the matching turn. The [Worker transport](../src/worker/container-harness.ts)
instead selects a dedicated instance per turn.

For mutually untrusted workloads, supply a transport that provisions a fresh
isolated instance, checks readiness, drains the response before destroying
it and reaps abandoned instances. Enforce egress restrictions for provider
and MCP origins outside the process.

## Standalone Node runner

For Antigravity CLI, install `agy` 1.5.32 on PATH and export `GEMINI_API_KEY`.
The adapter sets [`modelProvider` to `gemini`](https://antigravity.google/docs/install)
in a fresh home. The standalone runner can also copy just the local
`~/.gemini/antigravity-cli/antigravity-oauth-token` when no key is set.
It discards the copy after the turn. No personal settings, rules, plugins
or MCP configuration are imported. The HTTP API requires a provider key.
For an existing PostgreSQL database, apply migration 0006 to allow `agy`
runs. Gemini keys share the existing encrypted provider envelope.

For live Codex use, install Codex CLI 0.177.3 and configure its credentials. When no API key is set, the standalone runner
copies the existing Codex login to a private `0600` file in a temporary home.
Changes to the copy are discarded on exit. By default it runs one ephemeral turn
in an empty directory with a read-only sandbox, shell, plugins, apps and subagents disabled.

```sh
npm run smoke:codex
```

This spends model tokens. Each of two synthetic tests gets a $0.50 stop threshold and
45 seconds. Both verify HTTP 401 without auth, one authenticated tool call, matching
tool events, usage and the exact answer. The JPEG stripe order is random and absent
from the prompt and metadata.

For a custom Codex, Antigravity CLI or Claude SDK run, pipe one trusted JSON spec to `npm run --silent run:local`. The process
writes a compact summary to stdout and exclusively creates `events.ndjson` (0600) in
the current directory. Use a fresh output directory for each run. Example without MCP
(also spends model tokens) follows.

```json
{
  "runId": "demo",
  "harness": "codex",
  "model": "gpt-6.3-astra",
  "containerProfile": "minimal",
  "prompt": "Reply only OK.",
  "budget": { "maxUsd": 0.5, "softWarnUsd": 0.4, "timeoutMs": 45000 },
  "mcpServers": []
}
```

Populate each server's `name`, `url`, `bearerToken` and optional `headers` in memory.
Use HTTPS upstream or HTTP on 127.0.0.1. Keep secrets out of prompts and files.
The parent injects MCP credentials only on upstream requests. The Codex, Antigravity CLI
and Claude SDK children receive a minimal environment that can include the
provider API key. They reach MCP through private loopback URLs. Protect the
user account, temporary configuration and event file.
Other processes with the same UID can access that user's files. Use separate
OS identities or containers before running mutually untrusted jobs. Trust only
upstreams that keep credentials out of results.
