# Self-Hosting Userbase (Docker + SQLite)

Run a complete, AWS-free Userbase server in a single Docker container backed by an indexed local SQLite database (`/data/userbase.db` in WAL mode).

## Quick Start (Docker Compose + Automatic HTTPS via Caddy)

1. Point a DNS `A` / `AAAA` record (for example, `userbase.yourdomain.com`) to your server.
2. From `deploy/self-hosted/` in this repository, set `USERBASE_DOMAIN` and start the stack:

```bash
export USERBASE_DOMAIN=userbase.yourdomain.com
docker compose up -d --build
```

Or build the standalone image directly from the repository root:

```bash
docker build -f deploy/self-hosted/Dockerfile -t userbase-self-hosted .
```

3. Visit `https://userbase.yourdomain.com/` to open the Admin Panel.

### First Admin Bootstrap vs. Imported Instances

- **Fresh install:** When no admin exists yet in `/data/userbase.db`, the Admin Panel allows creating the first admin account. Once the first admin is created, public `POST /v1/admin/create-admin` is automatically locked down (`403 Forbidden`) so nobody else can register on your server.
  - You can also bootstrap the initial admin non-interactively via `USERBASE_ADMIN_EMAIL` and `USERBASE_ADMIN_PASSWORD`, or via CLI:
    ```bash
    docker compose exec userbase node scripts/create-admin.js \
      --email you@example.com --password 'strong-password' --full-name 'Your Name'
    ```
  - To explicitly allow additional admin signups temporarily, set `USERBASE_ALLOW_ADMIN_SIGNUP=1`.
- **Imported install (from `v1.userbase.com`):** Your existing admin account is already inside `userbase.db`. Public admin signup is disabled automatically — sign in with your existing `v1.userbase.com` email and password.

## Migrating from `v1.userbase.com` (1-Line SDK Cutover)

### Step 1: Export your tenant archive (`userbase.db.gz`)
- **Via Admin Panel** (when enabled on hosted Userbase): Go to **Account -> Export for Self-Hosting** and click **Export for Self-Hosting** (dry run) or **Freeze Writes & Final Export** (final cutover).
- **Via CLI (strictly read-only):**
  ```bash
  npx babel-node --presets @babel/preset-env src/userbase-server/scripts/export-tenant.js \
    --email you@example.com \
    --out ./userbase-export.db.gz \
    --cache-dir ./.export-cache
  ```
  Pass `--cache-dir` so a second final-cutover export reuses already-downloaded immutable S3 bundles and files.

### Step 2: Boot your self-hosted container with `USERBASE_IMPORT_URL`
Host `userbase-export.db.gz` on a short-lived pre-signed URL (or copy it into `/data/userbase.db` directly) and set:

```bash
USERBASE_IMPORT_URL="https://example.com/presigned/userbase-export.db.gz"
USERBASE_IMPORT_SHA256="<sha256-from-export-manifest>"
```

On first boot (when `/data/userbase.db` does not yet exist), the server stream-downloads the archive, verifies its SHA-256, decompresses atomically, runs SQLite `PRAGMA quick_check`, and moves it into `/data/userbase.db`. Set `USERBASE_FORCE_IMPORT_URL` only if you intentionally want to replace an existing `/data/userbase.db` during final cutover (remove the env var immediately after!).

### Step 3: Point your app at your self-hosted server (1 line)

If you use the npm package (`userbase-js`):

```js
window._userbaseEndpoint = 'https://userbase.yourdomain.com/v1/api'
import userbase from 'userbase-js'
```

If you load Userbase via `<script>` tag, your self-hosted server also serves the SDK directly with zero dependency on `sdk.userbase.com`:

```html
<script>
  window._userbaseEndpoint = 'https://userbase.yourdomain.com/v1/api'
</script>
<script src="https://userbase.yourdomain.com/sdk/2/userbase.js"></script>
```

## Platform Deploy Recipes

| Platform | Config file | Notes |
| --- | --- | --- |
| **VPS / Hetzner / DigitalOcean** | `docker-compose.yml` + `Caddyfile` | Auto-TLS via Caddy, persistent named volume `userbase_data:/data` |
| **Fly.io** | `fly.toml` | Create volume first: `fly volumes create userbase_data --size 10`, then `fly deploy -c deploy/self-hosted/fly.toml .` from repo root |
| **Render** | `render.yaml` | Single web service with a persistent disk mounted at `/data` (must be single-instance) |
| **Railway** | `railway.json` | Attach a Railway Volume mounted at `/data` |

> **Important (Single-Instance & Persistent Volume):** SQLite requires a single writer instance and a persistent volume mounted at `/data`. On startup, Userbase checks `/proc/mounts` and **refuses to boot** if `/data` is on the container's ephemeral root filesystem (set `USERBASE_ALLOW_EPHEMERAL_DATA=1` only for local dev or CI tests).

## Backups & Durability

- **Online Admin Panel Backup:** Go to **Account -> Consistent Backup** and click **Download Consistent Backup** (`GET /v1/admin/backup`). This uses SQLite's online `db.backup()` API, which is safe while the server is handling live WAL traffic, and streams a gzipped `.db.gz` snapshot.
- **Continuous Offsite Replication (Litestream):** Because `/data/userbase.db` runs in WAL mode with `synchronous=NORMAL`, you can run [Litestream](https://litestream.io/) alongside the container (mounting the same `/data` volume) to stream WAL frames continuously to S3, Cloudflare R2, Backblaze B2, or SFTP.

## Optional Email Configuration (Forgot Password)

Email is optional in self-hosted mode. If unconfigured, the server runs normally and password-reset requests return a clear `503` message instead of crashing.

Configure either **Resend** or **SMTP**:

| Env Var | Description |
| --- | --- |
| `RESEND_API_KEY` (or `USERBASE_RESEND_API_KEY`) | Resend API key |
| `SMTP_URL` (or `USERBASE_SMTP_URL`) | Standard SMTP URI (e.g. `smtps://user:pass@smtp.example.com:465`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE` | Discrete SMTP settings |
| `USERBASE_EMAIL_FROM` / `EMAIL_DOMAIN` | Sender address (defaults to `no-reply@<EMAIL_DOMAIN>`) |

## Environment Variables Reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `USERBASE_SELF_HOSTED` | `1` (in Docker) | Enables self-hosted mode (bypasses SaaS billing gates, serves `/sdk/2/userbase.js`, enables CORS & `//` normalization, locks admin signup) |
| `USERBASE_STORAGE_BACKEND` | `sqlite` (in Docker) | `sqlite` for local SQLite; unset / `aws` for DynamoDB + S3 |
| `USERBASE_SQLITE_PATH` | `/data/userbase.db` | Path to the SQLite database file |
| `USERBASE_ALLOW_EPHEMERAL_DATA` | unset | Set to `1` to bypass the persistent-volume mount check (dev/CI only) |
| `USERBASE_ALLOW_ADMIN_SIGNUP` | unset | Set to `1` to allow public `POST /v1/admin/create-admin` after initial admin exists |
| `USERBASE_ADMIN_EMAIL` / `USERBASE_ADMIN_PASSWORD` | unset | Optional non-interactive initial admin bootstrap |
| `USERBASE_IMPORT_URL` | unset | First-boot `.db` or `.db.gz` URL (downloaded only when SQLite file does not exist) |
| `USERBASE_FORCE_IMPORT_URL` | unset | Same as above, but overwrites an existing SQLite file on boot |
| `USERBASE_IMPORT_SHA256` | unset | Optional expected SHA-256 hex digest of the downloaded import archive |
| `USERBASE_ENABLE_SELF_HOSTED_EXPORT` | unset | Set to `1` to enable Admin Panel Export & Freeze Writes endpoints |
| `PORT` | `8080` | HTTP listen port |
