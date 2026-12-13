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
| [Harness](../src/runner/harness.ts) for Codex and Claude SDK | [Node registry](../src/runner/registry.ts) | `CloudflareContainerHarnessLayer` → Node registry in a fresh container |
| Harness for Managed Agents | `AnthropicManagedHarnessAdapter.layer` → hosted API | Same adapter and API |

The router uses Web Fetch requests and responses. The core also uses Node
APIs such as crypto and zlib. The Worker enables `nodejs_compat` and keeps
the SDK and subprocess imports in the Node images.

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
| `claude-sdk` | `claude-opus-5-5`, `claude-sonnet-5-5` |
| `anthropic-managed` | `claude-opus-5-5` with a whole-cent ceiling |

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
4. **Continue.** After a successful turn the coordinator retains prompts,
   MCP credentials and follow-up context in memory for up to 14 days.
   Codex and SDK receive prior prompts and masked final responses in a fresh
   working directory. Managed turns reuse the hosted session. Each turn gets
   a fresh timeout. The USD ceiling and event sequence span all turns.
   Reopen SSE after submitting a follow-up.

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

For each Codex or SDK turn the [Node proxy](../src/runner/mcp-proxy.ts)
creates a random path per server on loopback. It checks the Host and path,
rejects Origin headers and accepts only GET, POST and DELETE. It forwards
selected protocol headers, adds configured headers and injects the bearer
token in memory for the fixed upstream. It streams responses, including
base64 JPEGs, without following redirects or forwarding cookies or Location.

Codex reads private proxy and meter URLs from a temporary `0600` config.
Claude SDK receives its proxy URLs at initialization. Treat those URLs as
credentials. The runner revokes proxy access before stopping the harness.
Managed Agents instead receive MCP bearer tokens through a hosted vault.
See the [security model](../SECURITY.md) for provider keys and trust boundaries.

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
`POST /internal/runs/:id/cancel`. Never publish its port.

The Cloudflare adapter names each instance with a run ID and fresh UUID,
so late cancellation cannot target a later turn. It waits for `GET /healthz`
before forwarding work. These network policies apply to Cloudflare Containers.
Local `npm run dev` runs the adapters directly on the host.

## Self-hosting outside Cloudflare

The two Cloudflare adapter paths account for 363 lines (9.3%) out of 3,893
tracked source lines, including UI assets, declarations, comments and blanks.
The other 3,530 lines (90.7%) include the shared control plane, Node adapters
and UI. This measures file boundaries. It does not measure porting effort.

```sh
git ls-files -z src | xargs -0 wc -l
git ls-files -z src/worker src/storage/r2-store.ts | xargs -0 wc -l
```

Node with SQLite and the Cloudflare deployment are included. For Docker,
Fly Machines, Hetzner or AWS, supply the following wiring in a Node entry point.

1. **Replace the Worker and Durable Object.** Start from [dev.ts](../src/server/dev.ts).
   Pass options and a storage layer to `createControlServer` in
   [http.ts](../src/server/http.ts). This supplies UI assets and `NodeWebhooks`.
   Use one long-lived process, set `adminToken` and `encryptionKey`, and call
   `app.close()` on shutdown. For HTTPS behind a trusted reverse proxy, adapt
   the Node request URL to the public origin before the router checks browser
   origins. The stock wrapper constructs an HTTP URL. Keep SSE unbuffered.
2. **Replace Hyperdrive.** Bootstrap a dedicated PostgreSQL database with
   [step 1](deploy.md#1-bootstrap-an-empty-dedicated-postgresql-database).
   Pass a TLS connection string for `plane_backend` directly to `PgStoreLayer`,
   or inject its `Transaction` function backed by a pool. Keep role selection
   and project binding in the same transaction. No Supabase APIs are required.
3. **Replace R2.** Implement the [Bucket interface](../src/storage/r2-store.ts)
   against a private S3 or MinIO bucket. Map missing objects to `null`, expose
   `arrayBuffer()` on reads, preserve gzip bytes and content type on writes
   and implement delete. Supply it with
   `Layer.merge(PgStoreLayer(url), R2BlobStoreLayer(bucket))` to retain key
   validation, redaction and gzip consolidation.
4. **Replace Container bindings.** Build from the repository root with
   `docker build -f containers/light-mcp/Dockerfile -t plane-light .` and
   repeat for `studio-heavy` with a distinct tag. Implement the
   [getByName and fetch bindings](../src/worker/container-harness.ts) for
   both profiles, routing each name to a fresh private instance. Set
   `RUNNER_SECRET`, wait for readiness and forward requests over a protected
   network to HTTP port 8080. Preserve the bearer header, `x-provider-api-key`,
   JSON body, streaming NDJSON and cancellation route. Drain the stream
   before destroying the instance. Reap abandoned instances on failure.
5. **Recreate egress policy.** Restrict light runners to the selected provider
   and MCP origins with your own network controls. Override the light image's
   Cloudflare-specific `NODE_EXTRA_CA_CERTS` path with a valid CA bundle.
   Check cancellation, trace redaction, tenant isolation, egress and signed
   webhook delivery in staging.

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
The parent injects MCP credentials only on upstream requests. The Codex
and Claude SDK children receive a minimal environment that can include the
provider API key. They reach MCP through private loopback URLs. Protect the
user account, temporary configuration and event file.
Other processes with the same UID can access that user's files. Use separate
OS identities or containers before running mutually untrusted jobs. Trust only
upstreams that keep credentials out of results.
