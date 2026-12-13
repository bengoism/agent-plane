# agent-plane

Run Codex, Claude Agent SDK and Anthropic Managed Agents behind one HTTP API.
Send the same task to two harnesses, then compare their answers, tool calls,
latency and cost in the built-in Run Inspector.

## Why agent-plane?

- **One run API.** Switch between Codex, Claude Agent SDK and optional hosted
  Managed Agents without changing how you stream events or cancel a run.
- **Private MCP credentials.** A loopback proxy injects bearer tokens for Codex
  and Claude SDK. The runner keeps those tokens out of child environments,
  config files and container filesystems.
- **Self-service projects.** Create tenants, bring your own provider keys
  (encrypted with AES-256-GCM), rotate credentials and set UTC monthly limits.
- **A/B evaluations.** Give runs the same `evalGroupId` to see what changed
  against the oldest run. Open a run for its event timeline and masked trace.
- **Portable core.** Effect v4 layers connect the same Fetch router to local
  SQLite or standard PostgreSQL and ordinary Docker runner images.

## Run Inspector

In **Runs**, open an eval group to compare results. In this synthetic example,
both agents found the same two layout defects, with different costs and timings.

![Codex and Claude SDK results side by side, with cost and duration deltas](docs/assets/inspector-runs.png)

In **Projects**, check which provider keys each project uses, track monthly
spend and rotate client keys or webhook secrets.

![Two demo projects with masked key prefixes, BYOK settings and monthly budgets](docs/assets/inspector-projects.png)

## 60-second quickstart

Use Linux, Node.js 22.18+ and Bash. For a fresh local database, save a strong
admin password and a 32-byte key (generate with `openssl rand -base64 32`)
in your password manager. Reuse both across restarts.

```bash
read -rsp 'Admin password: ' ADMIN_TOKEN && echo
read -rsp 'Encryption key: ' ENCRYPTION_KEY && echo
export ADMIN_TOKEN ENCRYPTION_KEY
npm ci && npm test && npm run dev
```

Open [Run Inspector](http://127.0.0.1:8787/ui) as `admin` with that password.
Tests use simulated providers. You can explore the UI without a provider key.
The local server stores SQLite and traces in `.agent-plane/`.

### Start a run

For a **billable** request, choose **Projects → New project**, select
`light-mcp` and add an Anthropic API key. Save the project key and webhook
secret when shown. In another terminal, enter the **project** key below.

```bash
read -rsp 'Project API key: ' PROJECT_API_KEY && echo
curl -sS http://127.0.0.1:8787/v1/runs \
  -H "Authorization: Bearer $PROJECT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "harness":"claude-sdk","model":"claude-sonnet-5-5",
    "prompt":"Reply only OK.","evalGroupId":"hello",
    "budget":{"maxUsd":0.50,"softWarnUsd":0.40,"timeoutMs":45000}
  }'
```

A `202` response includes a `runId`. Open **Runs** to follow it. To compare
with Codex, install Codex CLI 0.177.3, add a Codex API key to the same project
and repeat with `"harness":"codex","model":"gpt-6.3-astra"`.

## Self-host with Docker Compose

Follow the [three-step setup](docs/self-host.md) to generate secrets, then
run `docker compose up -d` for the Node API, Inspector, PostgreSQL and a
private `light-mcp` runner. The optional `heavy` profile adds `studio-heavy`.

## API overview

Send `Authorization: Bearer <key>`. Project keys scope requests to one tenant.
The admin token grants access across all projects.

| Key | Method and path | Purpose |
| --- | --- | --- |
| Project | `POST /v1/runs` · `GET /v1/runs` | Start or filter runs |
| Project | `GET /v1/runs/:id` | Read status, usage and answer |
| Project | `GET /v1/runs/:id/events` · `GET /v1/runs/:id/trace` | Stream SSE or download gzipped NDJSON |
| Project | `POST /v1/runs/:id/messages` · `POST /v1/runs/:id/cancel` | Continue or stop a run |
| Project | `GET /v1/evals/:evalGroupId` | Compare runs |
| Admin | `POST /v1/projects` · `GET /v1/projects` | Provision or list projects |
| Admin | `GET /v1/projects/:slug` · `PATCH /v1/projects/:slug` | Inspect, configure or suspend |
| Admin | `POST /v1/projects/:slug/rotate-key` · `POST /v1/projects/:slug/rotate-webhook-secret` | Replace a credential |

## Architecture and portability

```text
Client or Inspector
        |
   Fetch router  (Node HTTP or Cloudflare Worker)
        |
   One coordinator per database
        +-- snapshots and events  -> SQLite or PostgreSQL
        +-- compressed traces     -> local files or R2
        +-- Codex / Claude SDK    -> Node or private Docker runner :8080
        +-- Managed Agents        -> Anthropic API
```

- **Portable** — The router, orchestration, metering and runner protocol sit
  outside the Cloudflare adapters. PostgreSQL uses native row-level security
  with no Supabase dependency.
- **Cloudflare** — The supplied deployment uses a Durable Object, Hyperdrive,
  R2 and Containers. See [deployment options](docs/architecture.md#self-hosting-outside-cloudflare)
  for other storage and runner configurations.

## Documentation

- [Architecture, API reference and standalone runner](docs/architecture.md)
- [Metering, model rates and budget limits](docs/metering.md)
- [Cloudflare deployment checklist](docs/deploy.md)
- [Security model and private reporting](SECURITY.md)
- [MIT license](LICENSE)
