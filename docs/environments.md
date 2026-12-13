# Runner environments

Open **Projects → Environments** in the [Inspector](http://127.0.0.1:8787/ui/projects)
to register a runner or change its HTTPS policy. The project form offers enabled
environments with a configured backend. Each project selects one environment.
Changes affect new runs and follow-up turns. A running turn keeps its initial policy.

| Slug | Image | Initial tier | Initial HTTPS policy |
| --- | --- | --- | --- |
| `minimal` | [runner-base](../containers/runner-base/Dockerfile) with Node, CA certificates, Codex CLI and Claude Agent SDK | standard-1 | restricted |
| `dev` | [runner-dev](../containers/runner-dev/Dockerfile) adds Git, Python 3, uv, curl, jq and ripgrep | standard-2 | restricted |

Installing software does not grant the agent shell access. Harness tools and MCP
configuration still determine what an agent can invoke.

## How routing works

- **Cloudflare** maps `imageRef` to a named image in [Wrangler](../wrangler.jsonc).
  Multiple slugs can select the same image with different policies. Each turn
  starts a fresh container sized by `resourceTier`. The webhook relay always
  uses the minimal image on standard-1, independently of catalog edits.
- **Docker Compose** maps the slug to a private HTTP(S) origin in
  `RUNNER_ENVIRONMENTS`. The image reference is descriptive here. Changing a
  URL requires recreating the control plane. Configure resource limits and
  egress externally. **Compose does not enforce the HTTPS policy.**
- **Local development** runs both stock profiles on the host. Hosted Managed
  Agents use their provider environment. The catalog check still applies to
  the project, but local and hosted execution bypass Cloudflare Containers.

On Cloudflare, `restricted` permits the selected provider, this turn's MCP
origins and exact additional HTTPS hosts. Use lowercase DNS names, one per
line in the UI, without IPs, wildcards, URLs or ports. Only add domains you
trust. `unrestricted` allows HTTPS to arbitrary public hostnames on port 443.
Both modes keep direct Internet access off and use
[HTTPS interception](https://developers.cloudflare.com/containers/configuration/outbound-traffic/).
The handler checks each request and returns redirects to the client for a
fresh decision. A wider policy can expose run data to additional destinations.

## Bring your own Dockerfile in five lines

**Only use operator-built images on a trusted, single-tenant self-hosted
installation.** The runner and agent share a user and handle credentials.
See [security boundaries](../SECURITY.md#custom-images) before adding packages.

Start with the [Compose setup](self-host.md). This example installs Python
and uv in [examples/data-python/Dockerfile](../examples/data-python/Dockerfile).
For a different package, change the last argument to `uv pip install`.

```dockerfile
FROM agent-plane-runner-base:local
USER root
COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/* && uv pip install --no-cache --system --break-system-packages openpyxl
USER node
```

Save the following as `docker-compose.override.yml` at the repository root.
Compose 2.17+ with BuildKit can supply the base directly from the minimal
service build. Keep the runner port private.

```yaml
services:
  control-plane:
    environment:
      RUNNER_ENVIRONMENTS: minimal=http://runner-minimal:8080,data-py=http://runner-data:8080
  runner-data:
    init: true
    networks: [runners]
    build:
      context: .
      dockerfile: examples/data-python/Dockerfile
      additional_contexts:
        agent-plane-runner-base:local: service:runner-minimal
    environment:
      RUNNER_SECRET: ${RUNNER_SECRET:?set in .env}
```

Run `docker compose up -d --build`. Register the environment once in the
Inspector with slug `data-py`, name `Python data` and image reference
`data-py`. Choose it when creating a project. To also run the dev service,
include `,dev=http://runner-dev:8080` in the same map and add `--profile dev`
to Compose commands.

### Browser and office tools

The [browser example](../examples/browser-office/Dockerfile) adds Playwright,
Chromium, Python, LibreOffice, Poppler and fonts. Use `CHROMIUM_PATH` as
Playwright's executable path. Run the supplied [override](../examples/browser-office/docker-compose.override.yml)
from the repository root, then register `browser-office` as both slug and
image reference. This override maps minimal and browser-office.

```sh
docker compose -f docker-compose.yml -f examples/browser-office/docker-compose.override.yml up -d --build
```

## API

Use an admin bearer token to create or edit an environment. A project bearer
token can list enabled environments. Administrators see disabled records too.
`runnerAvailable` reports a configured mapping. Check the service's health
separately. Registering a record never builds, pulls or starts an image.

```sh
base=http://127.0.0.1:8787/v1/environments
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" "$base"
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"slug":"data-py","name":"Python data","imageRef":"data-py"}' "$base"
curl -fsS -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"egressMode":"restricted","allowedHosts":["docs.example.org"],"resourceTier":"standard-2","enabled":true}' "$base/data-py"
```

Slugs match `^[a-z0-9][a-z0-9-]{1,48}$`. Name and image reference are required
on creation. Use a label or an OCI reference with an optional tag or SHA-256
digest. Never include a URL or credentials. Defaults are enabled, restricted
HTTPS, an empty list and
`standard-1`. Tiers range from `standard-1` through `standard-3`. Patch only
the fields you want to change. Disable a record to block further turns.
Project requests keep `defaultProfile`. An explicit run `profile` must match it.

## Upgrade

Back up storage and drain turns before upgrading. PostgreSQL migration
[0004](../migrations/0004_environments.sql) and SQLite startup migrate
`light-mcp` to `minimal`. The old name remains an input alias. Historical
`studio-heavy` rows keep their slug with a disabled environment. To resume,
map that slug to a compatible private runner and enable it, or change the
project's default. Replace the old runner URL variables with
`RUNNER_ENVIRONMENTS`. Compose defaults to `minimal=http://runner-minimal:8080`.
