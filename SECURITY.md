# Security

## Report a vulnerability

Please use GitHub’s [private reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)
when **Report a vulnerability** is available. If that option is missing,
contact a repository maintainer privately to arrange a secure channel.
Keep details out of public issues and pull requests.

Include the affected commit, runtime, impact and minimal steps using synthetic
data. Remove tokens, request bodies, traces and identifying details.

## Trust boundaries

- **Access.** The Inspector and admin token cover every project. Use a project
  bearer key for client requests. The database retains its SHA-256 digest and
  display prefix. Creation and rotation return new credentials once.
- **Stored secrets.** [AES-256-GCM](src/storage/crypto.ts) protects the webhook
  secret and provider configuration with fresh 12-byte IVs. Authenticated
  additional data binds each ciphertext to `projectId:webhook_secret` or
  `projectId:provider_keys`. Back up the 32-byte encryption key separately.
- **Runners.** For Codex and Claude SDK, the [loopback proxy](src/runner/mcp-proxy.ts)
  injects MCP tokens and extra headers in memory. Treat the private URLs as
  credentials. Provider API keys enter the child environment. Managed Agents
  use a hosted vault for MCP tokens. Trust only approved upstreams and isolate
  mutually untrusted jobs with separate OS identities or containers.
- **Outbound traffic.** Administrators allowlist exact HTTPS MCP URLs.
  Webhook SSRF checks reject non-public DNS results and pin the destination
  IP across retries, preserving the TLS hostname and disabling redirects.
  [Verify signatures](docs/architecture.md#signed-webhooks) before processing.
- **Storage.** PostgreSQL [row-level security](docs/architecture.md#postgresql-roles-and-row-level-security)
  scopes tenant transactions to one project. The backend login can also
  assume an admin role. Keep it, the database and runner ports private.
  Restrict access to SQLite, event logs and trace storage. Masking can leave
  sensitive content in responses and traces.

Keep secrets out of names, prompts, URLs, metadata and logs. See the
[deployment checklist](docs/deploy.md) for role separation and secret setup.

## Custom images

[Custom Dockerfiles](docs/environments.md) are for trusted, single-tenant
self-hosting only. The official images run as `node` with root-owned,
read-only application files and an explicit child environment. An image
author can still replace the runner. Agent and server share a UID, and the
server handles runner, provider and MCP credentials. Never accept tenant
Dockerfiles or untrusted package installers in a shared deployment.

Cloudflare enforces HTTPS policy outside each agent container. Compose
requires host-side network controls to restrict access, including access
to private networks and metadata services. Treat catalog fields as visible
to authenticated projects. Keep secrets out of image references and hostnames.
Multi-tenant custom images would require isolation and an external gateway
for egress, credential injection and metering.
