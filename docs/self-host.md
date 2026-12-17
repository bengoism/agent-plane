# Self-host with Docker Compose

Run one Node control plane, PostgreSQL 17 and a private `minimal` runner
on a single host. The Inspector, API, project credentials, budgets and webhooks
use the [shared router](architecture.md#effect-v4-layers). No Cloudflare
account or provider key is needed to explore the UI.

## Start in three steps

Use a fresh checkout with Docker Engine, Docker Compose 2.17+ with BuildKit and
OpenSSL. Run the commands from the repository root.

1. **Create a private configuration file** for a new installation.

   ```sh
   umask 077
   cp .env.example .env
   ```

2. **Generate five independent secrets.** Run the following once on the new
   template. It fills the empty fields without printing the values. Keep a
   secure copy, especially of `ENCRYPTION_KEY`. Reuse it across restarts.

   ```sh
   (
     set -e
     umask 077
     while IFS= read -r line; do
       case "$line" in
         POSTGRES_PASSWORD=|PLANE_BACKEND_PASSWORD=|ADMIN_TOKEN=|RUNNER_SECRET=|ENCRYPTION_KEY=)
           value=$(openssl rand -hex 32)
           printf '%s%s\n' "$line" "$value" ;;
         *) printf '%s\n' "$line" ;;
       esac
     done < .env > .env.new
     mv .env.new .env
   )
   ```

   Alternatively, fill each blank with a fresh `openssl rand -hex 32`.
   Use hex for the database passwords so they fit directly into URLs.
   Keep the file private and check for exported variables that could
   override it. Never share expanded Compose configuration or container
   inspection output.

3. **Start the stack** and wait for healthy services.

   ```sh
   docker compose up -d
   docker compose ps -a
   ```

   The first build can take several minutes. Expect `bootstrap` to exit
   with code 0. Open [Run Inspector](http://127.0.0.1:8787/ui) with username
   `admin` and the `ADMIN_TOKEN` password from your secret store or `.env`.
   Only the control plane publishes a port, on host loopback. Change `PORT`
   in `.env` to select a different host port.

Choose **Projects → New project** and select `minimal`. Save the project
key and webhook secret when shown. Add per-project provider keys for billable
runs or set optional `GEMINI_API_KEY`, `CODEX_API_KEY` and `ANTHROPIC_API_KEY` defaults in
`.env` and run `docker compose up -d` again. See the [run API](architecture.md#run-api).

## Optional runners

The `dev` and `browser-office` profiles enable shell by default.
Use only for [trusted projects](../SECURITY.md#shell-execution).
For development, uncomment the `RUNNER_ENVIRONMENTS` line in `.env`.

```sh
docker compose --profile dev up -d --build
docker compose --profile dev ps
```

For [browser, document, chart and graphics tools](environments.md#browser-and-office-tools),
use this mapping in `.env` and start the
matching profile. To run both, append `,dev=http://runner-dev:8080` and
include `--profile dev` too.

```dotenv
RUNNER_ENVIRONMENTS=minimal=http://runner-minimal:8080,browser-office=http://runner-browser-office:8080
```

```sh
docker compose --profile browser-office up -d --build
docker compose --profile browser-office ps
```

Wait for the selected runner to become healthy before choosing it in Projects.
Include the profile on future starts and upgrades. The control plane rejects projects and
runs with a missing runner mapping. See [runner environments](environments.md)
for custom Dockerfiles, browser tools, API examples and upgrades.

## Operations and trust boundaries

- **Use a trusted host and trusted workloads.** Compose containers share
  the host's Linux kernel. Turns reuse a runner process and OS identity,
  with a fresh temporary home and a separate cancellation ID per turn.
  For mutually untrusted tenants, use a fresh microVM per turn, for example
  with Cloudflare Containers, Fly Machines on Firecracker or Kata Containers.
- **Limit access.** Keep Docker access private. PostgreSQL uses a separate
  internal network. Runner ports stay unpublished, with outbound network
  access for providers and MCP. Compose does not enforce the Cloudflare
  outbound allowlist. Restrict egress at the host or network
  boundary, including access to internal services and metadata endpoints.
  Only configure trusted MCP servers. See the [security model](../SECURITY.md).
- **Terminate TLS** at a trusted reverse proxy on the same host. Set
  `PUBLIC_ORIGIN` to its exact HTTPS origin, for example
  `https://plane.example.org`, then recreate the control plane with
  `docker compose up -d`. Forward the original Host, Origin and Authorization
  headers, disable response buffering for SSE and limit access to admin
  routes. The control plane checks browser origins against that fixed value.
- **Keep one control plane per database.** The one-shot bootstrap runs
  locked migrations and configures the restricted `plane_backend` login.
  The migration password stays out of the running control plane. Repeated
  starts preserve projects and credentials. Use `docker compose down` for
  graceful shutdown and `docker compose up -d --build` after code updates.
  Follow-up sessions end at restart. Adding `-v` to `down` deletes data.
- **Back up all three parts together.** Stop new runs, let active turns
  finish and stop the control plane. Take a PostgreSQL backup (including
  roles), snapshot the `traces` volume, and keep the matching
  `ENCRYPTION_KEY` in a separate secret store. Encrypt backups and test
  restoring them on an isolated host. Restore the matching keys before
  starting the application. Changing the key in `.env` cannot re-encrypt
  existing project secrets.

## Rotate ENCRYPTION_KEY

A single 32-byte key (hex or standard padded base64) still writes v1.
A keyring accepts up to eight comma-separated `id:key` entries without
spaces. Use unique, case-sensitive IDs of 1–64 ASCII letters, digits,
dots, underscores or hyphens. IDs are visible in v2 ciphertexts. Never
reuse an ID for different key material.

1. **Deploy both keys, new one first.** Generate a fresh 32-byte key and set
   `ENCRYPTION_KEY="k2:<new>,k1:<old>"` in your secret store (for example
   AWS Secrets Manager), Cloudflare secret or private Compose `.env`.
   Keep any existing IDs. A previously unnamed key can become `k1`.
   The first entry writes v2. Reads select the matching ID for v2 or try
   the ring for v1. Cut over the single coordinator before rekeying.
   Readers with only the old configuration cannot open new writes.
2. **Re-encrypt online.** Use the same keyring and a direct PostgreSQL
   `DATABASE_URL` for `plane_backend`. Run from the checkout with those
   variables exported. In Compose, prefix each command with
   `docker compose exec -T control-plane` to use its environment.

   ```sh
   npm run db:rekey -- --dry-run
   npm run db:rekey
   npm run db:rekey -- --dry-run
   ```

   The scan authenticates every stored provider configuration and webhook
   secret. Each changed project commits separately and advances its revision
   to prevent a concurrent save from restoring old ciphertext. Retry a
   concurrent request if it returns “Project changed, retry”. If the scan
   fails, keep both keys, correct the problem and rerun. Already current
   fields are left untouched.
3. **Retire the old key** only after all writers use `k2` and the final scan
   reports zero fields to re-encrypt. Deploy `ENCRYPTION_KEY="k2:<new>"`.
   Keep the ID prefix even with one key. Retain the old key separately for
   backups that need it. Keep any private bootstrap file in sync before
   reusing it with `--force`.

The database stays online throughout re-encryption. Changing startup secrets
still requires a rollout. For single-host Compose, drain active turns before
each `docker compose up -d --build`. Recreating the coordinator briefly
interrupts service and ends in-memory follow-up sessions. The command covers
PostgreSQL only. Keep the keys needed by any local development SQLite files.

## Running the Node entry point separately

After [database bootstrap](deploy.md#1-bootstrap-an-empty-dedicated-postgresql-database),
use Node 22.18+ and `npm ci`. Export `DATABASE_URL` with the `plane_backend`
login, `ADMIN_TOKEN`, `RUNNER_SECRET`, `ENCRYPTION_KEY` and `RUNNER_ENVIRONMENTS`.
Use private HTTP(S) origins without paths or credentials for the runners.
For example, set `RUNNER_ENVIRONMENTS=minimal=http://runner-minimal:8080`. Start with `npm start`.
The defaults are `HOST=0.0.0.0`, `PORT=8787` and `TRACES_DIR=/data/traces`.
Outside Compose, set `HOST=127.0.0.1` for local access and choose an absolute,
private, writable trace directory. Send SIGTERM or SIGINT to the Node process
to drain the coordinator before storage closes.
