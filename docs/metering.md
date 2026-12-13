# Metering and budgets

**Read the latest usage snapshot.** Each `usage` event contains cumulative
counters. Summing events double-counts earlier work. Divide `costUsdNanos`
by 1,000,000,000 for USD. The [run API](architecture.md#run-api) also returns
`costUsd` as a decimal string with nine places.

A run's `maxUsd` is a stop threshold. Providers report usage after doing work.
A response in flight can push spend above the threshold, and an interrupted
run can only report usage received so far. A guaranteed invoice ceiling
requires provider-side enforcement.

## Token pricing

These are the rates in [pricing.ts](../src/contracts/pricing.ts) and the
Claude adapters, in **nanodollars per token**. They estimate token list cost
without regional or speed surcharges. The Inspector uses these constants
independently of any negotiated rates or provider invoice.

| Model | Ordinary input | Cache read | Cache write | Output |
| --- | ---: | ---: | ---: | ---: |
| `gpt-6.3-astra` up to 272,000 input | 8,000 | 400 | 10,000 | 40,000 |
| `gpt-6.3-astra` above 272,000 input | 16,000 | 800 | 20,000 | 60,000 |
| `claude-opus-5-5` | 4,000 | 200 | 5,000 (5m) / 8,000 (1h) | 20,000 |
| `claude-sonnet-5-5` | 2,000 | 100 | 2,500 (5m) / 4,000 (1h) | 10,000 |

Normalized `inputTokens` includes cache reads and writes. The calculator
checks that the counts are nonnegative safe integers and reads plus writes
fit within input. It prices each category once, without rounding cache reads.

```text
ordinary = inputTokens - cachedInputTokens - cacheWriteInputTokens
cost     = ordinary * inputRate + cachedInputTokens * readRate
         + sum(writesByTTL * writeRateByTTL) + outputTokens * outputRate
```

For example, 1,000 Astra input tokens including 600 reads and 100 writes,
plus 50 output tokens, cost 5,640,000 nanodollars ($0.00564).

## Codex and the 272,000-token boundary

The [Codex adapter](../src/runner/codex-adapter.ts) assumes 30-minute writes
for [Astra pricing](https://developers.openai.com/api/docs/pricing/). The CLI
does not report write TTL. One JSONL turn can contain several model requests.

1. A [loopback OTLP receiver](../src/runner/meter.ts) extracts numeric
   `response.completed` counters during execution. It deduplicates by
   `observedTimeUnixNano` and excludes the CLI startup probe (two input tokens,
   no output or cache). Each response is priced at its own input tier.
2. At **272,000 total input tokens or fewer**, every request fits the lower
   tier. The final JSONL `turn.completed` counters replace the running estimate.
3. **Above 272,000**, the sum cannot identify each request's tier. Two
   150,000-token requests both qualify for the lower rate. A single 300,000-token
   request uses the higher rate throughout. A successful turn requires OTLP
   totals matching JSONL input, output, cache reads and writes. Missing or
   inconsistent counters fail verification.

## Claude SDK and Managed Agents

Claude reports uncached input separately. Both adapters add reads and writes
to normalize input. The default write rate is 1.25× ordinary input (five
minutes). Reported one-hour writes cost 2×, adding 3,000 nanodollars each
for Opus or 1,500 for [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview).

- [Claude SDK](../src/runner/claude-sdk-adapter.ts) replaces repeated frames
  for the same message ID. It reconciles against final `modelUsage` totals,
  pricing each model separately, including subagents, compaction and other
  auxiliary calls. The fallback `result.usage` covers the main loop.
- [Managed Agents](../src/runner/anthropic-managed-adapter.ts) polls ordered
  event pages, deduplicates IDs and reads cumulative session snapshots.
  The adapter sets a [provider budget](https://platform.claude.com/docs/en/managed-agents/sessions)
  in whole cents at session creation. The provider may count runtime and
  tools toward its limit. See [session usage](https://platform.claude.com/docs/en/managed-agents/session-observability).

## Warnings and stops

The coordinator emits `budget.warning` at the observed `softWarnUsd`
threshold. At or above the effective ceiling it stops the harness and records
`budget.exceeded`. A follow-up gets a new timeout. Codex and SDK receive
the remaining run budget. Managed sessions retain cumulative usage.

- **Codex** revokes MCP, sends SIGTERM to the process group, checks every
  50 ms and escalates to SIGKILL after 500 ms if needed. Stdout and OTLP
  stay open through exit to collect late usage before temporary home removal.
  The experimental CLI guard uses `floor(maxUsd × 100000)` when the result
  is 2–272,000. It weights input at 1 and output at 4. This conservative
  approximation can stop small runs early, especially on cache hits.
- **Claude SDK** also receives `maxBudgetUsd`. Cleanup revokes MCP, aborts
  the query and closes the stream.
- **Managed Agents** can report a provider budget stop. The coordinator
  requests interruption and cleanup of a stopped hosted session.

## Monthly budgets

Each turn counts toward the UTC month in which it starts. On the first
follow-up in a new month, prior cost becomes `monthBaseNanos`. This keeps
earlier spend out of the new month without resetting the run ceiling.

The Projects view shows measured spend. For admission the coordinator instead
reserves the greater of observed cost and ceiling for each running job, less
any prior-month base. It serializes this check per project and caps new work
at the remaining balance. Managed ceilings round down to whole cents.
If no additional spend fits, admission returns HTTP 402.

For example, with a $10 monthly limit, $6 in completed runs and an active
$3 reservation, a new $2 request is capped at $1. Unused reservation becomes
available when a turn ends. In-flight spend can still exceed either limit.
