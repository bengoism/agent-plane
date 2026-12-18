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
  `projectId:provider_keys`. With a [keyring](docs/self-host.md#rotate-encryption_key),
  v2 appends `:kid` to that binding. Back up the keys separately.
- **Runners.** For Codex, Antigravity CLI and Claude SDK, the [loopback proxy](src/runner/mcp-proxy.ts)
  injects MCP tokens and extra headers in memory. Treat the private URLs as
  credentials. Provider API keys enter the child environment. Hosted agents
  use an Anthropic vault, temporary Google credentials or encrypted OpenAI session credentials for MCP tokens. Trust only approved upstreams and isolate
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

## OpenAI managed agents

`openai-managed` sends prompts and tool data to OpenAI. Sessions persist
for follow-ups. Check your project's retention and residency requirements.
The coordinator requests deletion at session close, eviction or recovery.
Physical cleanup can continue asynchronously. A failed deletion leaves a
private cleanup handle. For an ambiguous create, recovery searches by a
random request ID. An empty lookup remains pending for 24 hours, after
which a successful empty lookup clears the handle. Check the provider
dashboard for orphaned sessions if creation or cleanup fails.

Use `providerKeys.openaiApiKey` for hosted BYOK and `codexApiKey` for the
CLI. When Codex is registered, platform use requires a dedicated coordinator
secret `OPENAI_MANAGED_API_KEY`. Never inject it into a runner. Keep CLI
keys, managed keys and mutually untrusted tenants in separate OpenAI
projects. The service rejects matching CLI and managed keys within the
resolved project and platform configuration. It cannot detect shared
accounts behind different keys or compare credentials across tenants.

Shell off selects `environment.type: "none"`, including under restricted
egress. Only shell-enabled, unrestricted profiles may create a hosted
sandbox. Restricted shell and shell changes on follow-up return HTTP 422.
No web search or container environment secrets are configured.
[Remote MCP](https://developers.openai.com/api/docs/guides/agents-api/tools/mcp)
runs from the OpenAI service outside sandbox networking. Only project-approved
HTTPS Streamable HTTP URLs are accepted. OpenAI encrypts per-session HTTP
authorization and omits it from the session resource. Extra headers and
legacy SSE transports are rejected with 422. Scope tokens narrowly and
trust the server with the data it receives. The adapter excludes raw tool
arguments, results and provider errors from traces and masks final text.

## Google managed agents

`google-managed` sends prompts and tool data to Google with `store: true`
for background execution and multi-turn history. Check your account's
retention and residency terms before use. The coordinator deletes the
sandbox, temporary MCP credentials and stored interactions at session close,
eviction or recovery. Set `GOOGLE_MANAGED_RETAIN_INTERACTIONS=true` only
when debugging requires stored history. Failed cleanup stays pending for
retry. If creation fails before Google returns resource IDs, check the
provider console for orphaned resources. Never delete unidentified resources
on a shared account.

Keep the managed platform key in a separate Google Cloud project from
`agy` and other tenants’ BYOK accounts. A shell-enabled CLI can read its
own key and access resources belonging to its entire Google project.
Use `GOOGLE_MANAGED_API_KEY` for the coordinator and `GEMINI_API_KEY` for
the CLI. The service rejects identical platform keys but cannot detect
distinct keys belonging to the same Google project. Use a separate Google
project per trust boundary, including for `providerKeys.geminiApiKey` which
both harnesses can use within that tenant.

The managed platform key stays in the coordinator. Google's stored interactions can
return inline MCP headers in clear text. The adapter rejects extra headers,
creates a random [credential](https://aistudio.google.com/docs/agent-credentials)
for each bearer token and sends only the reference in tools. Clients cannot
supply Google resource IDs. Keep secrets out of URLs and prompts.

Restricted sandboxes receive an explicit domain allowlist or disabled
networking. MCP runs outside that sandbox and requires separate project URL
approval. Search and URL context are omitted in all modes. Shell-disabled
runs supply a nonempty MCP-only tool list, since an empty list enables
provider defaults. A deny hook covers automatic file tools and code execution.
[Hooks](https://aistudio.google.com/docs/agent-hooks) can fail open and be
modified inside the sandbox. Treat file access as possible and keep sensitive
files out of the sandbox.

## Shell execution

Reserve [shell-enabled environments](docs/environments.md#shell-access) for
trusted projects and inputs. Migration 0005 enables shell on `dev` and seeds
`browser-office` with shell enabled. The default `minimal` keeps shell off.
Treat prompts, documents and tool output as potential sources of instructions.

Cloudflare provides a disposable microVM per turn. Codex uses
`danger-full-access` for shell-enabled container turns. Claude SDK pre-approves
Bash and file operations. Antigravity CLI auto-approves actions subject to
explicit [deny rules](docs/environments.md#shell-access). These rules rely
on CLI enforcement. Shell-enabled turns can read the process environment. A separate working directory prevents accidental
mixing of files with configuration. It provides no isolation between processes
with the same UID. Although the child environment excludes `RUNNER_SECRET`,
code can access same-user process data, provider credentials and loopback
capabilities. Masking and HTTPS restrictions cannot prevent all disclosure.
An external egress gateway for provider keys and MCP tokens is planned for v2.

Compose reuses runner containers, so code can affect other turns. On a local
host, Claude commands run with the host user's privileges. Use dedicated,
isolated hosts for trusted work and keep shell off for untrusted workloads.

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
