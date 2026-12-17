# Deploy agent-plane

Read the [architecture overview](architecture.md#cloudflare-deployment) and
[security model](../SECURITY.md) before provisioning. Reserve one database
for one coordinator deployment.

Use Bash, Node 22.18+ or 24, authenticated `gh`, and a Cloudflare account with Containers enabled.
Run from the repo root. Keep shell tracing off and store credentials outside the checkout.

## 1. Bootstrap an empty, dedicated PostgreSQL database

Use an owner connection with TLS and privileges to create and grant roles.
Keep this migration login separate from the runtime login.

```bash
npm ci
read -rsp 'PostgreSQL migrator URL: ' DATABASE_MIGRATOR_URL; echo
export DATABASE_MIGRATOR_URL
file=~/.config/agent-plane/bootstrap.env
npm run db:bootstrap -- --out "$file"
npm run db:status
export -n DATABASE_MIGRATOR_URL
```

Bootstrap runs migrations, creates the restricted `plane_backend` login and
saves credentials in a private 0600 file. Back it up outside the repository.
It generates `ENCRYPTION_KEY` unless supplied as 64 hex characters or 32 bytes
in standard padded base64, or as a [keyring](self-host.md#rotate-encryption_key).
Keep the matching keys for restores. Follow the rotation procedure before
retiring a key.

The default database has no projects. To seed projects during bootstrap,
append `--projects alpha:dev,beta:minimal`. The bootstrap checks enabled
environments against the two stock image references, or against the mapped
slugs if you supply `RUNNER_ENVIRONMENTS` for self-hosting. The output file
includes credentials such as `PROJECT_ALPHA_API_KEY` and
`PROJECT_ALPHA_WEBHOOK_SECRET`. Use `--force` with the original file to
retry. Subsequent UI rotations supersede those saved project credentials.
An explicit `PLANE_BACKEND_PASSWORD` (printable ASCII) overrides the saved
password. Update Hyperdrive if it changes.

## 2. Create private storage and an uncached connection

```bash
npx wrangler login
read -rp 'Private bucket name: ' TRACES_BUCKET_NAME
npx wrangler r2 bucket create "$TRACES_BUCKET_NAME" --no-update-config
```

Set a retention policy. In **Cloudflare → Hyperdrive → Create**, connect to
the database host over TLS as `plane_backend` using the saved password.
Disable caching so credential rotations and suspensions take effect immediately.
Copy the Hyperdrive ID. Keep the owner URL out of Cloudflare.

## 3. Upload Worker secrets

Upload only the three platform secrets below. Accept creation of the draft
Worker on first use. Supply optional provider defaults with
`npx wrangler secret put GEMINI_API_KEY`,
`npx wrangler secret put CODEX_API_KEY` and `npx wrangler secret put ANTHROPIC_API_KEY`
only if projects should be able to run on platform credentials.

```bash
node -e 'const {ADMIN_TOKEN,RUNNER_SECRET,ENCRYPTION_KEY}=require("node:util").parseEnv(require("node:fs").readFileSync(0,"utf8"));
  process.stdout.write(JSON.stringify({ADMIN_TOKEN,RUNNER_SECRET,ENCRYPTION_KEY}))' < "$file" | npx wrangler secret bulk
```

## 4. Enable releases and check the next push to main

Pull requests run typecheck, tests and a Wrangler dry run on Node 22 and 24.
To check the Worker and all three images locally with Docker running, use
`npx wrangler deploy --dry-run --outdir dist`. Only pushes to `main` can
run migrations and deploy. Both jobs use the `production` environment.
Deployment depends on successful migrations.

Use a Cloudflare deploy token scoped to the target account with Worker and Container publishing access.
Set repository Actions secrets and variables. Omit the public URL variable to skip the CI health check.

```bash
printf %s "$DATABASE_MIGRATOR_URL" | gh secret set DATABASE_MIGRATOR_URL
unset DATABASE_MIGRATOR_URL
gh secret set CLOUDFLARE_API_TOKEN
gh secret set CLOUDFLARE_ACCOUNT_ID
gh variable set HYPERDRIVE_ID
gh variable set TRACES_BUCKET_NAME --body "$TRACES_BUCKET_NAME"
read -rp 'Worker HTTPS origin without trailing slash: ' url
gh variable set AGENT_PLANE_PUBLIC_URL --body "$url"
```

Merge the reviewed PR to main. After **verify → migrate → deploy** succeeds, check for three HTTP 200s.

```bash
curl -fsS -o /dev/null -w '/healthz %{http_code}\n' "$url/healthz"
node --input-type=module - "$url" "$file" <<'JS'
import { parseEnv } from "node:util"
import { readFileSync } from "node:fs"
const env = parseEnv(readFileSync(process.argv[3], "utf8"))
for (const path of ["/ui", "/v1/projects"]) {
  const res = await fetch(process.argv[2] + path, {headers: {authorization: "Bearer " + env.ADMIN_TOKEN}, redirect: "error"})
  console.log(path, res.status)
  if (res.status !== 200) process.exitCode = 1
}
JS
```

Wrangler builds a local `agent-plane-runner-base:local` for the two derived
images, then builds `minimal`, `dev` and `browser-office` for `RunnerContainer`.
The webhook relay always uses `minimal`. Migration 0005 enables shell on `dev`
and seeds `browser-office` with shell on. Review [shell access](environments.md#shell-access)
before upgrading. Use a Docker
builder with access to local tags. Drain active turns before the v2 Durable
Object migration removes the two previous runner classes. The coordinator
is unchanged. Review [environment upgrades](environments.md#upgrade).

## 5. Provision projects

Sign in at `/ui` as `admin` with `ADMIN_TOKEN`. Use **Projects → New project**
or [POST /v1/projects](architecture.md#provision-a-project). Choose an enabled environment,
set trusted HTTPS endpoints and a [monthly USD limit](metering.md#monthly-budgets), then add provider keys
if needed. Save the API key and webhook secret when shown. Send only the
project key to the run API. Keep administrator access separate from clients.

Test real provider access and signed webhook delivery in staging. Use public
HTTPS hostnames with public DNS records. The Worker validates addresses with
DNS over HTTPS. A dedicated webhook-only container uses the pinned IP for
every attempt and disables redirects. Keep request headers, request bodies
and one-time responses out of logs.

## Maintaining migrations

Add sorted SQL files under `migrations/` without transaction control.
Only the migration owner runs `npm run db:migrate` and `npm run db:status`.
The [migration runner](../src/storage/migrate.ts) takes a transaction-scoped
advisory lock, verifies SHA-256 checksums and commits the schema and ledger
together. Keep applied files immutable.
