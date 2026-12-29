# Glacier Studio Share Server

A small, self-hosted server for sharing private videos from **Glacier Studio**.

When you click **Copy link** in the Glacier Studio recorder on your computer, it uploads the video to your own server and gives you a private link (`/v/...`) to send to someone. They open the link in any browser—including iPhone Safari—and watch without logging in, seeing ads, or being tracked.

- **One small Node.js process, zero npm dependencies.** Uses Node's built-in HTTP server, crypto, and SQLite.
- **Private by default.** 192-bit random links, `noindex` and `no-referrer`, no analytics or third-party requests, instant switch-off, optional expiry, and generic link previews that never leak the video title.
- **Disk or S3 storage.** Keep videos on the server's own disk (with full Range support for iPhone seeking) or in any S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi).
- **Safe uploads.** Large files stream straight to disk without buffering in memory. Failed uploads or trimmed replacements never break the live video.

## 10-minute setup (Docker)

1. **Copy the example settings file:**

   ```bash
   cp .env.example .env
   ```

2. **Generate a strong secret** (32+ characters):

   ```bash
   openssl rand -base64 32
   ```

3. **Edit `.env`** and fill in at least `STUDIO_API_SECRET` and `PUBLIC_URL` (for example `https://videos.example.com`). Add `DISPLAY_NAME` if you want your name shown to viewers.

4. **Start the server:**

   ```bash
   docker compose up -d --build
   ```

5. **Check that it is healthy:**

   ```bash
   curl http://127.0.0.1:3000/health
   ```

   You should see `{"ok":true,"storage":"disk"}`.

6. **Put HTTPS in front** (see below), then **connect the Glacier Studio recorder** on your computer by putting the same secret and public URL into `~/.config/studio.env` (or whatever `secretFile` your recorder config points to):

   ```env
   STUDIO_SITE=https://videos.example.com
   STUDIO_API_SECRET=paste-the-same-secret-here
   ```

   Restart Glacier Studio, record a clip, and click **Copy link**.

## Running without Docker

Requires **Node.js 22.13+ or 24 LTS** (zero packages to install):

```bash
cp .env.example .env
# Edit .env with your STUDIO_API_SECRET and PUBLIC_URL
node src/server.js
```

Run it as a background service with `systemd` on Linux or `launchd` on macOS.

## Settings

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `STUDIO_API_SECRET` | Yes | — | Shared secret between the recorder and this server. Must be at least 32 random characters; the server refuses to start if missing or weak. |
| `PUBLIC_URL` | Recommended | `http://localhost:3000` | Public address viewers open, e.g. `https://videos.example.com` (no trailing slash). |
| `DISPLAY_NAME` | No | `Glacier Studio` | Name shown in the viewer header, subtitle, and generic link preview. |
| `ACCENT_COLOR` | No | `#2563EB` | 6-digit hex color for the play button and active controls. Text contrast adjusts automatically. |
| `CTA_TEXT` | No | — | Optional button label shown when a video is shared with a call-to-action (e.g. `Book a call`). Must be set together with `CTA_URL`. |
| `CTA_URL` | No | — | Optional `https://` link for the call-to-action button (e.g. `https://cal.example.com/alex`). |
| `CTA_PROMPT` | No | `Want to continue the conversation?` | Short line shown next to the call-to-action button. |
| `UNAVAILABLE_MESSAGE` | No | Generic message | Calm message shown on 404 (bad, switched-off, or expired links). |
| `STORAGE_DRIVER` | No | `disk` | `disk` saves videos under `DATA_DIR/objects`; `s3` uses an S3-compatible bucket. |
| `DATA_DIR` | No | `./data` (`/data` in Docker) | Folder holding `studio.db` (SQLite) and, in disk mode, `objects/`. |
| `MAX_VIDEO_MB` | No | `5120` | Maximum video size in MB (1 to 5120). |
| `TRUST_PROXY` | No | `false` | Set `true` behind a reverse proxy (Caddy/nginx) so rate limiting sees client IPs. |
| `HOST` | No | `0.0.0.0` | Network interface to bind. |
| `PORT` | No | `3000` | Port to listen on. |
| `S3_ENDPOINT` | If `s3` | — | S3 API endpoint, e.g. `https://s3.us-east-1.amazonaws.com` or `https://acct.r2.cloudflarestorage.com`. |
| `S3_BUCKET` | If `s3` | — | Private bucket name. Keep the bucket private; the server issues short-lived signed links. |
| `S3_ACCESS_KEY_ID` | If `s3` | — | S3 access key ID. |
| `S3_SECRET_ACCESS_KEY` | If `s3` | — | S3 secret access key. |
| `S3_REGION` | No | `auto` | S3 signing region (e.g. `us-east-1`, or `auto` for R2). |
| `S3_URL_STYLE` | No | `path` | `path` (default, works with MinIO/R2/most hosts) or `virtual` (bucket in hostname). |

## Putting HTTPS in front

`docker-compose.yml` binds the server to `127.0.0.1:3000` so only a reverse proxy on the same machine can reach it.

With **[Caddy](https://caddyserver.com/)** (automatic free Let's Encrypt certificates), a complete `Caddyfile` is just:

```caddyfile
videos.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Make sure `TRUST_PROXY=true` and `PUBLIC_URL=https://videos.example.com` are set in `.env`.

If you use **nginx**, turn off request buffering and raise the body limit so large video uploads stream straight through:

```nginx
client_max_body_size 5120m;
proxy_request_buffering off;
```

If you use S3 storage, video files upload directly from the recorder to your bucket and stream directly from your bucket to the viewer, so large files never even pass through your proxy.

## Backups

Everything lives in `DATA_DIR`:

- `studio.db` — video links, titles, expiry dates, and view counts.
- `objects/` — uploaded MP4s and posters (only when `STORAGE_DRIVER=disk`).

To take a clean backup with Docker:

```bash
docker compose stop
docker run --rm -v share-server_studio_data:/data -v "$(pwd):/backup" alpine \
  tar czf /backup/studio-backup-$(date +%Y%m%d).tar.gz -C /data .
docker compose start
```

Without Docker, stop the service (or copy `studio.db` with `sqlite3 data/studio.db ".backup backup.db"`) and back up `data/`.

## Updating

With Docker:

```bash
git pull
docker compose up -d --build
```

Without Docker:

```bash
git pull
# Restart your node process / systemd service
```

Database schema updates are applied automatically on startup and keep existing data intact.

## Running tests

```bash
npm test
```

## License

MIT — see [LICENSE](LICENSE).
