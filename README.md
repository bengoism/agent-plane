# agent-plane

Run Codex, Antigravity CLI, Claude Agent SDK and hosted agents from Anthropic, Google and OpenAI behind one HTTP API.
Send the same task to two harnesses, then compare their answers, tool calls,
latency and cost in the built-in Run Inspector.

## Why agent-plane?

- **One run API.** Switch between Codex, Antigravity CLI, Claude Agent SDK and optional hosted
  Managed Agents without changing how you stream events or cancel a run.
- **Private MCP credentials.** A loopback proxy injects bearer tokens for Codex,
  Antigravity CLI and Claude SDK. The runner keeps those tokens out of child environments,
  config files and container filesystems.
- **Self-service projects.** Create tenants, bring your own provider keys
  (encrypted with AES-256-GCM), rotate credentials and set UTC monthly limits.
- **A/B evaluations.** Give runs the same `evalGroupId` to see what changed
  against the oldest run.
- **Run Inspector.** Follow a run live as a grouped timeline or waterfall, with
  nested subagent threads, per-thread cost and masked provider errors.
- **Portable core.** Effect v4 layers connect the same Fetch router to local
  SQLite or standard PostgreSQL and ordinary Docker runner images.

## Run Inspector

Open a run to follow it live. The timeline groups repeated tool calls, nests
each subagent's steps under its thread and shows what every thread cost. Select
a step to inspect its input, output and call ID next to the timeline.

![Run timeline with an expanded subagent thread, per-step cost and the inspector open on a failed command](docs/assets/inspector-detail.png)

Switch to **Waterfall** to see where the time went. Bars share one colour per
category, so parallel subagents, slow tools and failed steps stand out.

![Colour-coded waterfall with two parallel subagent spans, grouped tool calls and a legend](docs/assets/inspector-waterfall.png)

**Runs** lists every run with its status, model, duration and cost. Runs that
failed or exceeded their budget are marked. Open one to read the provider
error with secrets masked. Open an eval group, such as `nav-375` in this
synthetic example, to compare Codex and Claude Agent SDK side by side.

![Runs list with status pills, project chips, an A/B eval group and a run over budget](docs/assets/inspector-runs.png)

In **Projects**, check which provider keys each project brings, track monthly
spend against its limit, rotate credentials and manage runner environments.

![Two projects with masked key prefixes, BYOK providers and monthly budgets, above four runner environments](docs/assets/inspector-projects.png)

## Get started

Docker Compose starts the Node API, Run Inspector, PostgreSQL 17 with row-level
security (RLS) and a private `minimal` runner. The runner includes **Codex CLI**,
**Antigravity CLI** and **Claude Agent SDK**. You don't need Node.js or Codex on the host.

1. In a fresh checkout with Docker Compose v2 and OpenSSL, create a private config.

   ```sh
   umask 077 && cp .env.example .env
   ```

2. Run `openssl rand -hex 32` once per blank in `.env` or
   [generate all five secrets at once](docs/self-host.md#start-in-three-steps).
   Back up the secrets and reuse them across restarts.

3. Start the stack, then open [http://127.0.0.1:8787/ui](http://127.0.0.1:8787/ui)
   as `admin` with `ADMIN_TOKEN` from `.env`. You can explore without a provider key.

   ```sh
   docker compose up -d
   ```

See [runner environments](docs/environments.md) for the optional development
runner, browser and office tools, and custom Dockerfiles.

### Start a run

For a **billable** request, choose **Projects → New project**, select
`minimal` and add an Anthropic API key. Save the project key and webhook
secret when shown. In Bash, enter the **project** key when prompted.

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

A `202` response includes a `runId`. To try Codex in the same container, add a
Codex API key to the project and repeat with `"harness":"codex","model":"gpt-6.3-astra"`.
Keep `evalGroupId` set to `hello` and compare both runs in **Runs**.

To try **Antigravity CLI**, set a Gemini API key in **Projects** or supply
`GEMINI_API_KEY` as a platform default. Choose **Runs → New run**, enter the
project key and select `agy` with `gemini-4-hydrogen-low`. The form submits
one billable request using the project’s environment. The same fields work
in the JSON above. See [all Gemini 4 model IDs](docs/architecture.md#run-api)
and [metering limits](docs/metering.md#antigravity-cli).

To run **OpenAI managed Codex** directly from the coordinator, apply migration
0008 on PostgreSQL. Choose `minimal`, set **OpenAI managed API key** on the
project or configure `OPENAI_MANAGED_API_KEY` on the coordinator. Use a
separate OpenAI project from the local CLI. Select `openai-managed` in
**Runs → New run** or use `"harness":"openai-managed","model":"gpt-6.3-astra"`
in the example above. Read the [security boundaries](SECURITY.md#openai-managed-agents)
and [budget limitations](docs/metering.md#openai-managed-agents) before enabling it.

**Local dev without Docker** requires Linux and Node.js 22.18+.
[Export the required secrets](docs/architecture.md#local-control-plane), then run
`npm ci && npm test && npm run dev`. SQLite and traces live in `.agent-plane/`.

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

## Modular & pluggable infrastructure

The core uses Effect v4 layers (`Layer`). You can swap each adapter independently
while keeping the same Fetch router and run API.

```text
Client or Inspector
        |
   Fetch router  (Node HTTP or Cloudflare Worker)
        |
   One coordinator per database
        +-- snapshots and events  -> SQLite or PostgreSQL
        +-- compressed traces     -> local files or R2
        +-- Codex / agy / Claude SDK -> Node or private HTTP runner :8080
        +-- Hosted agents         -> Anthropic, Gemini Interactions or OpenAI Agents API
```

| Layer | Options |
| --- | --- |
| Runtime | Node HTTP ([Docker Compose](docs/self-host.md), VPS, Fly) or [Cloudflare Worker + Durable Object](docs/deploy.md) |
| Database | Standard PostgreSQL with native RLS (Neon, Supabase, RDS, self-hosted) or local SQLite |
| Traces | Local disk volume or Cloudflare R2. Implement the `Bucket` interface for S3 or MinIO. |
| Sandboxes | Private Docker runners (Compose for trusted hosts and workloads), Cloudflare Containers (microVMs) or custom Firecracker, Fly or Kata runners over the shared HTTP protocol on `:8080` |
| Harnesses | Codex CLI, Antigravity CLI, Claude Agent SDK and optional hosted agents from Anthropic, Google and OpenAI behind one `Harness` contract |

See [how to wire your own storage and runner adapters](docs/architecture.md#self-hosting-outside-cloudflare).

## Documentation

- [Self-host with Docker Compose](docs/self-host.md)
- [Architecture, API reference and standalone runner](docs/architecture.md)
- [Metering, model rates and budget limits](docs/metering.md)
- [Cloudflare deployment checklist](docs/deploy.md)
- [Security model and private reporting](SECURITY.md)
- [MIT license](LICENSE)
