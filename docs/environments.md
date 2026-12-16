# Runner environments

Open **Projects → Environments** in the [Inspector](http://127.0.0.1:8787/ui/projects)
to register a runner or change its HTTPS policy. The project form offers enabled
environments with a configured backend. Each project selects one environment.
Changes affect new runs and follow-up turns. A running turn keeps its initial policy.

| Slug | Image | Initial tier | HTTPS | Shell |
| --- | --- | --- | --- | --- |
| `minimal` | [runner-base](../containers/runner-base/Dockerfile) with Node, CA certificates, Codex CLI, Antigravity CLI and Claude Agent SDK | standard-1 | restricted | off |
| `dev` | [runner-dev](../containers/runner-dev/Dockerfile) adds Git, Python 3, uv, curl, jq, ripgrep, unzip, zip and file | standard-2 | restricted | on |
| `browser-office` | [runner-browser-office](../containers/runner-browser-office/Dockerfile) includes the dev tools plus [browser, office and graphics tools](#browser-and-office-tools) | standard-3 | restricted | on |

## Shell access

**Only enable shell access for trusted projects.** The **Allow shell and file
writes** checkbox sets `allowShell` for every project using the environment.
Only administrators can change it. The control plane reads it at the start of
each turn. The public run and message endpoints reject an `allowShell` field.
The container server also requires `RUNNER_ALLOW_SHELL=1` or it returns 403
for a shell request. Compose sets this only on dev and browser-office.
Cloudflare sets it per turn when the policy permits shell and neither the
image nor the profile is minimal. Keep shell off in the minimal catalog entry.

With shell enabled, Codex, Antigravity CLI and Claude SDK start in a fresh writable workspace
separate from their private configuration directory. Every turn also gets a private temporary directory
for `TMPDIR`, `TEMP` and `TMP`. Cleanup removes all three directories. Send files through an approved MCP tool before the
turn ends. Follow-ups get a new workspace.

Codex uses medium reasoning and `workspace-write` locally. In the container
server it uses `danger-full-access` because standard Docker blocks the user
namespaces required by bubblewrap. Claude SDK pre-approves Bash, Read, Write,
Edit, Glob and Grep with `dontAsk`. With shell off, Codex uses low reasoning
and a read-only sandbox with the shell tool disabled. Claude SDK keeps only
Agent and the configured MCP tools.

Antigravity CLI uses [permissions.deny](https://antigravity.google/docs/permissions)
in the temporary settings file. With shell off, `command(*)`, `read_file(*)`,
`write_file(*)`, `read_url(*)`, `execute_url(*)` and `download_url(*)` block terminal,
file and URL actions. A private `~/.gemini/config/hooks.json` adds a
`PreToolUse` check that allows only final answers and this turn's MCP servers.
The wrapper returns an explicit denial on checker errors. Enforcement depends
on agy loading and running user hooks. To keep MCP tools usable without file
reads, the runner makes the schema cache read-only. This triggers agy's
[eager loading fallback](https://antigravity.google/docs/mcp) and includes
tool schemas in model input, which can increase token costs.
Restricted Cloudflare runners allow Gemini requests to
`https://generativelanguage.googleapis.com`.

To verify a CLI build, put its `agy` on PATH and run
`TEST_AGY=1 node --test --test-name-pattern="real agy" test/agy-adapter.test.ts`
from the checkout. The adapter runs the binary in a temporary home against
loopback Gemini and MCP fixtures with synthetic credentials. The test checks
tool denials, an allowed MCP call and a successful final response.

The base image includes agy 1.5.32 for Linux amd64 and arm64. A separate
build stage checks the archive SHA-256 before extraction. Only the executable
(339 MiB on amd64) enters the runner. The resulting amd64 base image fits the
[standard-1 disk limit](https://developers.cloudflare.com/containers/platform-details/limits/) of 8 GB.

Cloudflare runs each turn in a disposable microVM. The agent shares a user
with the runner and can access credentials inside it. Compose reuses that
user across turns. Local development gives code access to your host account.
Keep untrusted work off shell-enabled runners until an external egress gateway
holds provider keys and MCP tokens outside the container. See the
[security boundaries](../SECURITY.md#shell-execution).

## How routing works

- **Cloudflare** maps `imageRef` to a named image in [Wrangler](../wrangler.jsonc).
  Multiple slugs can select the same image with different policies. Each turn
  starts a fresh container sized by `resourceTier`. The webhook relay always
  uses the minimal image on standard-1, independently of catalog edits.
- **Docker Compose** maps the slug to a private HTTP(S) origin in
  `RUNNER_ENVIRONMENTS`. The image reference is descriptive here. Changing a
  URL requires recreating the control plane. Each stock runner shares a
  separate network with the control plane. Configure resource limits and
  egress externally. **Compose does not enforce the HTTPS policy.**
- **Local development** runs all stock profiles on the host. Hosted Managed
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

For HTTPS interception, set `NODE_EXTRA_CA_CERTS` to a readable PEM file
on the runner. Cloudflare supplies this setting automatically. Codex, Antigravity CLI and
Claude SDK keep the extra roots for Node and combine them with
`/etc/ssl/certs/ca-certificates.crt` when present. Each turn sets
`SSL_CERT_FILE`, `CURL_CA_BUNDLE` and `REQUESTS_CA_BUNDLE` to the same
private file in its temporary home. If the extra file is missing, unreadable
or a symbolic link, the tools keep their default trust settings.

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
COPY --from=ghcr.io/astral-sh/uv:0.9.18@sha256:5713fa8217f92b80223bc83aac7db36ec80a84437dbc0d04bbc659cae030d8c9 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/* && uv pip install --no-cache --system --break-system-packages openpyxl
USER node
```

Save the following as `docker-compose.override.yml` at the repository root.
Compose 2.17+ with BuildKit can supply the base directly from the minimal
service build. Keep the runner port private. For a trusted custom runner
that needs shell, also set `RUNNER_ALLOW_SHELL: "1"` on that service.

```yaml
services:
  control-plane:
    networks: [runner-data-net]
    environment:
      RUNNER_ENVIRONMENTS: minimal=http://runner-minimal:8080,data-py=http://runner-data:8080
  runner-data:
    init: true
    networks: [runner-data-net]
    build:
      context: .
      dockerfile: examples/data-python/Dockerfile
      additional_contexts:
        agent-plane-runner-base:local: service:runner-minimal
    environment:
      RUNNER_SECRET: ${RUNNER_SECRET:?set in .env}
networks:
  runner-data-net: {}
```

Run `docker compose up -d --build`. Register the environment once in the
Inspector with slug `data-py`, name `Python data` and image reference
`data-py`. Choose it when creating a project. To also run the dev service,
include `,dev=http://runner-dev:8080` in the same map and add `--profile dev`
to Compose commands.

## Browser and office tools

Start the official [Compose profile](self-host.md#optional-runners) or choose
`browser-office` on Cloudflare. In addition to the dev tools, the image includes

- LibreOffice Impress and Writer, Poppler, qpdf, Ghostscript, `python-pptx`,
  `python-docx` and pypdf for documents and PDFs.
- ImageMagick (`montage`), `resvg`, `rsvg-convert`, Cairo, CairoSVG and Pillow
  for graphics. For example, run `resvg input.svg output.png`.
- Headless OpenCV and the [YuNet model](https://github.com/opencv/opencv_zoo/tree/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet)
  for offline CPU face detection and crop selection.
- Fontconfig, fontTools, `eot2ttf`, DejaVu, Liberation, Carlito and Noto fonts.
- Matplotlib, NumPy, pandas and openpyxl for charts and spreadsheets. Altair
  and `vl_convert` render Vega-Lite charts to SVG and PNG without a browser.

Shell turns inherit `EMF_PLUS_DISABLE=1` so LibreOffice uses the EMF
fallback for embedded EMF+ graphics during PDF export. They also inherit
`YUNET_MODEL_PATH`, the path to the read-only model. In Python, use
`cv2.FaceDetectorYN.create(os.environ["YUNET_MODEL_PATH"], "", (width, height))`
with the dimensions of the input image.

Both Python and Node Playwright bindings use the system Chromium when given
`CHROMIUM_PATH` as the executable path.
In Node use `require("playwright")` with the supplied `NODE_PATH`. The image
targets headless use and omits desktop OpenGL drivers.

Run the [offline smoke test](../examples/browser-office/smoke.sh) after
building the runner. It opens Chromium from Python and Node, checks text in
PDFs exported from slides and documents, runs YuNet on a synthetic image,
renders charts and SVG, and packages a contact sheet and spreadsheet.

```sh
docker build -t agent-plane-runner-base:local -f containers/runner-base/Dockerfile .
docker build -t browser-office:local -f containers/runner-browser-office/Dockerfile .
docker run --rm --network none -i browser-office:local sh < examples/browser-office/smoke.sh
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
  -d '{"egressMode":"restricted","allowedHosts":["docs.example.org"],"resourceTier":"standard-2","allowShell":false,"enabled":true}' "$base/data-py"
```

Slugs match `^[a-z0-9][a-z0-9-]{1,48}$`. Name and image reference are required
on creation. Use a label or an OCI reference with an optional tag or SHA-256
digest. Never include a URL or credentials. New environments start enabled with shell off, restricted
HTTPS, an empty list and
`standard-1`. Tiers range from `standard-1` through `standard-3`. Patch only
the fields you want to change. Disable a record to block further turns.
Project requests keep `defaultProfile`. An explicit run `profile` must match it.

## Upgrade

Back up storage and drain turns before upgrading.
[Migration 0005](../migrations/0005_environment_shell.sql) and SQLite startup
**enable shell access for existing dev projects**. Move untrusted projects
to `minimal` first or disable shell on `dev` before resuming traffic.
An existing `browser-office` record keeps its settings and starts with shell
off. Review any custom mapping that already uses the new stock image name.
Rebuild custom runners on the updated base before enabling shell access.

PostgreSQL migration
[0004](../migrations/0004_environments.sql) and SQLite startup migrate
`light-mcp` to `minimal`. The old name remains an input alias. Historical
`studio-heavy` rows keep their slug with a disabled environment. To resume,
map that slug to a compatible private runner and enable it, or change the
project's default. Replace the old runner URL variables with
`RUNNER_ENVIRONMENTS`. Compose defaults to `minimal=http://runner-minimal:8080`.
