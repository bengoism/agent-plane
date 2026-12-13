# agent-plane

Local runner for harness-independent agent jobs. This first slice implements Codex with
`gpt-6.3-astra`. Claude SDK and Anthropic Managed Agents are contract options only.
`studio-heavy` and `light-mcp` label the intended container profile. Container provisioning,
the control plane and Run Inspector are future work.

## Run locally

Use Linux, Node 22.18+ and npm. The offline suite uses fake executables and loopback HTTP.
Zod validates input and CLI events. JPEG encoding is a smoke-test-only dev dependency.

```sh
npm ci
npm run typecheck
npm test
```

For live use, install Codex CLI 0.177.3 and log in with file-backed auth. The runner
links only the existing Codex login into a temporary home. It runs one ephemeral turn
in an empty directory with a read-only sandbox, shell, plugins, apps and subagents disabled.

```sh
npm run smoke:codex
```

This spends model tokens. Each of two synthetic tests gets a $0.50 stop threshold and
45 seconds. Both verify HTTP 401 without auth, one authenticated tool call, matching
tool events, usage and the exact answer. The JPEG stripe order is random and absent
from the prompt and metadata.

For a custom run, pipe one trusted JSON spec to `npm run --silent run:local`. The process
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
  normalizes cache counts before charging. The CLI reports no write TTL. Claude
  pricing assumes five-minute writes.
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
