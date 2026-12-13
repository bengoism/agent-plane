# Deploy agent-plane

Use Bash, Node 22.18+ or 24, authenticated `gh`, and a Cloudflare account with Containers enabled.
Run from the repo root. Keep shell tracing off and store credentials outside the checkout.

### 1. Bootstrap an empty, dedicated Supabase project

In **Connect**, copy the session pooler URL (port 5432, IPv4 for GitHub runners) with the
URL-encoded owner password and TLS (`?sslmode=verify-full`). Keep the same owner for migrations.
Disable the Data API for this private database.

```bash
npm ci
read -rsp 'Supabase migrator URL: ' DATABASE_MIGRATOR_URL; echo
export DATABASE_MIGRATOR_URL
npm run db:bootstrap -- --out ~/.config/agent-plane/bootstrap.env
npm run db:status
export -n DATABASE_MIGRATOR_URL
file=~/.config/agent-plane/bootstrap.env
```

Back up the 0600 file securely. Defaults are `bengt` (studio-heavy) and `zaga` (light-mcp).
To add a project, run `npm run db:bootstrap -- --force --projects example:light-mcp`
with the same file. This preserves existing keys. An explicit `PLANE_BACKEND_PASSWORD`
(printable ASCII) overrides the saved password. Update Hyperdrive if it changes.

### 2. Create private storage and an uncached connection

```bash
npx wrangler login
read -rp 'Private bucket name: ' TRACES_BUCKET_NAME
npx wrangler r2 bucket create "$TRACES_BUCKET_NAME" --no-update-config
```

Set a retention policy. In **Cloudflare → Hyperdrive → Create**, use the
[direct Supabase host](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/)
with TLS, `postgresql://plane_backend:<encoded PLANE_BACKEND_PASSWORD>@db.<ref>.supabase.co:5432/postgres`.
Disable caching and copy the Hyperdrive ID. Keep the owner URL out of Cloudflare.

### 3. Pin destinations and upload Worker secrets

In the private file, set `PROJECT_SETTINGS` → `bengt.mcpUrls` to `["https://<bengt-host>/mcp"]`.
Keep the generated webhook secrets. Add `agentId` and `environmentId` for Managed Agents if needed.
In Supabase SQL Editor pin the actual Bengt HTTPS endpoint before enabling delivery.

```sql
UPDATE projects SET webhook_url='https://<bengt-host>/api/webhooks/agent-plane' WHERE slug='bengt';
```

Upload only these five secrets. Accept creation of the draft Worker on first use.

```bash
node -e 'const {ADMIN_TOKEN,RUNNER_SECRET,PROJECT_SETTINGS}=require("node:util").parseEnv(require("node:fs").readFileSync(0,"utf8"));
  process.stdout.write(JSON.stringify({ADMIN_TOKEN,RUNNER_SECRET,PROJECT_SETTINGS}))' < "$file" | npx wrangler secret bulk
npx wrangler secret put CODEX_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
```

### 4. Enable releases and check the next push to main

Use a Cloudflare deploy token scoped to the target account with Worker and Container publishing access.
Set repository Actions secrets and variables. Omit the public URL variable to skip CI smoke tests.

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
for (const [path, key] of [["/ui", env.ADMIN_TOKEN], ["/v1/runs", env.BENGT_API_KEY]]) {
  const res = await fetch(process.argv[2] + path, {headers: {authorization: "Bearer " + key}, redirect: "error"})
  console.log(path, res.status)
  if (res.status !== 200) process.exitCode = 1
}
JS
```

### 5. Connect lobba-ai/bengt

Set `AGENT_PLANE_URL` and `AGENT_PLANE_INSPECTOR_URL` to the Worker HTTPS origin without `/ui`.
Set `AGENT_PLANE_API_KEY` from `BENGT_API_KEY` and `AGENT_PLANE_WEBHOOK_SECRET` from
`BENGT_WEBHOOK_SECRET` in Bengt's secret store. Redeploy Bengt. Keep the admin token private.
