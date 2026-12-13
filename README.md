# agent-plane

Harness-agnostic Managed Agents control plane, container runner, and Run Inspector shared across Bengt, Zaga, and Lobba.

- **Control plane:** Cloudflare Workers + Postgres + R2 (`/v1/runs`, SSE, Standard Webhooks, USD budget caps, Run Inspector & A/B evals)
- **Container runner (`agent-runner`):** Thin normalized event/usage adapter directly over `codex` (`gpt-6.3-astra`), `@anthropic-ai/claude-agent-sdk`, and `anthropic-managed`
- **Container profiles:** `studio-heavy` (Bengt: LibreOffice + Chromium + fonts) & `light-mcp` (Zaga: egress-locked + base64-JPEG vision MCP)
