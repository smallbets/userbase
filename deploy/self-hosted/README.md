# Self-Hosting Userbase (Docker + SQLite)

Run a complete, AWS-free Userbase server in a single multi-arch (`linux/amd64` & `linux/arm64`) Docker container (`ghcr.io/dvassallo/userbase:latest`) backed by an indexed local SQLite database (`/data/userbase.db` in WAL mode).

> **Paid Hosted Userbase Customers — Free White-Glove Migration:**
> If you are a paid hosted Userbase customer, you do **not** have to handle the migration yourself. [Contact the Userbase team](https://userbase.com/contact/) (or email `support@userbase.com`) to request a **free white-glove migration** — we will export your data, help stand up your self-hosted instance, and handle the cutover for you.

## Migrating from Hosted Userbase in 3 Steps

### Step 1: Freeze writes and download your `.db.gz` export

1. Sign in to the hosted Userbase Admin Panel (`https://v1.userbase.com`) and open **Account -> Export for Self-Hosting**.
2. *(Optional dry run)* Click **Export for Self-Hosting** first to test importing into your new server without pausing production traffic.
3. For final cutover, click **Freeze Writes & Final Export** to pause writes on hosted Userbase and download your consistent `userbase.db.gz` snapshot (note the SHA-256 checksum displayed in the panel; you can click **Unfreeze Writes** at any time if you need to roll back).

<details>
<summary>Alternative: Export via CLI (strictly read-only)</summary>

```bash
npx babel-node --presets @babel/preset-env src/userbase-server/scripts/export-tenant.js \
  --email you@example.com \
  --out ./userbase-export.db.gz \
  --cache-dir ./.export-cache
```

Pass `--cache-dir` so a second final-cutover export reuses already-downloaded immutable S3 bundles and files.
</details>

### Step 2: Boot `ghcr.io/dvassallo/userbase:latest` with a persistent volume and load your `.db.gz`

Deploy `ghcr.io/dvassallo/userbase:latest` on any host with a persistent volume mounted at `/data` (see [Platform Deploy Recipes](#platform-deploy-recipes) below for Docker Compose / VPS, Fly.io, Railway, and Render), and load your export in either of two ways:

- **Option A — Automatic first-boot import (`USERBASE_IMPORT_URL`):** Upload your `userbase.db.gz` to a short-lived pre-signed URL (e.g., S3, R2, or a temporary private host) and set:

  ```bash
  USERBASE_IMPORT_URL="https://example.com/presigned/userbase.db.gz"
  USERBASE_IMPORT_SHA256="<sha256-from-export-panel>"
  ```

  On first boot (when `/data/userbase.db` does not exist yet), Userbase stream-downloads the archive, verifies its SHA-256, decompresses atomically, runs SQLite `PRAGMA quick_check`, and moves it into `/data/userbase.db`.
  - If you ran a dry run earlier and want to overwrite an existing `/data/userbase.db` for final cutover, set `USERBASE_FORCE_IMPORT_URL` instead — and remove the env var immediately after boot!

- **Option B — Direct volume copy:** Decompress `gunzip -c userbase.db.gz > userbase.db` and place it at `/data/userbase.db` on your persistent volume (readable/writable by UID `1001`) before starting the container.

Once booted, sign in to `https://your-userbase-domain/` with your existing hosted Userbase admin email and password.

### Step 3: Point your app to your self-hosted server

Update your `userbase.init` call with your new domain:

```js
userbase.init({
  appId: 'YOUR_APP_ID',
  endpoint: 'https://your-userbase-domain',
})
```

If you load Userbase via `<script>` tag, your self-hosted server also serves the SDK directly at `/sdk/2/userbase.js` with zero dependency on `sdk.userbase.com`:

```html
<script src="https://your-userbase-domain/sdk/2/userbase.js"></script>
<script>
  userbase.init({
    appId: 'YOUR_APP_ID',
    endpoint: 'https://your-userbase-domain',
  })
</script>
```

> **Note for older npm `userbase-js` (`<= 2.8.0`):** If your app imports an older npm release of `userbase-js` that does not yet accept `endpoint` in `userbase.init(...)`, either load `/sdk/2/userbase.js` from your self-hosted server or set `window._userbaseEndpoint = 'https://your-userbase-domain/v1'` before calling `userbase.init({ appId })`.

---

## Quick Start (Fresh Install with Docker Compose + Automatic HTTPS)

1. Point a DNS `A` / `AAAA` record (for example, `userbase.yourdomain.com`) to your server.
2. From `deploy/self-hosted/` (or with just `docker-compose.yml` and `Caddyfile`), set `USERBASE_DOMAIN` and start the stack using the prebuilt GHCR image:

```bash
export USERBASE_DOMAIN=userbase.yourdomain.com
docker compose up -d
```

3. Visit `https://userbase.yourdomain.com/` to open the Admin Panel and create your first admin account.

### Optional Fallback: Building the Image Locally from Source

If you prefer to build the Docker image yourself instead of pulling `ghcr.io/dvassallo/userbase:latest`, run from the repository root:

```bash
docker build -f deploy/self-hosted/Dockerfile -t userbase-self-hosted .
```

Or uncomment the `build:` section in `deploy/self-hosted/docker-compose.yml` and run `docker compose up -d --build`.

### First Admin Bootstrap vs. Imported Instances

- **Fresh install:** When no admin exists yet in `/data/userbase.db`, the Admin Panel allows creating the first admin account. Once the first admin is created, public `POST /v1/admin/create-admin` is automatically locked down (`403 Forbidden`) so nobody else can register on your server.
  - You can also bootstrap the initial admin non-interactively via `USERBASE_ADMIN_EMAIL` and `USERBASE_ADMIN_PASSWORD`, or via CLI:
    ```bash
    docker compose exec -u userbase userbase node scripts/create-admin.js \
      --email you@example.com --password 'strong-password' --full-name 'Your Name'
    ```
  - To explicitly allow additional admin signups temporarily, set `USERBASE_ALLOW_ADMIN_SIGNUP=1`.
- **Imported install (from `v1.userbase.com`):** Your existing admin account is already inside `userbase.db`. Public admin signup is disabled automatically — sign in with your existing `v1.userbase.com` email and password.

## Platform Deploy Recipes

All recipes below default to the prebuilt multi-arch image `ghcr.io/dvassallo/userbase:latest` (with local `docker build` available as an optional fallback).

| Platform | Default Image / Config | Notes |
| --- | --- | --- |
| **Docker Compose / VPS (Hetzner, DigitalOcean, etc.)** | `docker-compose.yml` + `Caddyfile` (`ghcr.io/dvassallo/userbase:latest`) | Auto-TLS via Caddy, persistent named volume `userbase_data:/data`. Run `USERBASE_DOMAIN=userbase.yourdomain.com docker compose up -d`. |
| **Fly.io** | `fly.toml` (`ghcr.io/dvassallo/userbase:latest`) | Create volume first: `fly volumes create userbase_data --size 10 --region iad`, then `fly deploy -c deploy/self-hosted/fly.toml`. |
| **Railway** | Docker Image service: `ghcr.io/dvassallo/userbase:latest` | In Railway, choose **New -> Docker Image -> `ghcr.io/dvassallo/userbase:latest`**, attach a Volume mounted at `/data`, keep 1 replica, and set healthcheck path `/ping`. (`railway.json` is included if deploying from a forked repo / building from source.) |
| **Render** | `render.yaml` (`ghcr.io/dvassallo/userbase:latest`) | Single web service (`runtime: image`) with a persistent disk mounted at `/data` (must be single-instance). |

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
