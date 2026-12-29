# Glacier Studio Share Server

A small, self-hosted server for sharing private videos from **Glacier Studio**.

When you click **Copy link** in the Glacier Studio recorder on your computer, it uploads the video to your own server and gives you a private link (`/v/...`) to send to someone. Anyone with the link can watch, copy or forward it. Share it like a password. Messaging services that preview the URL can read the page, including its title, even though the preview tags are generic.

The server uses Node's HTTP, crypto and SQLite modules with no npm dependencies. It stores playback sessions, timestamps and approximate progress locally. The viewer makes no third-party requests. View counts are client reports and can be forged by a link holder.

Switching off or expiring a link blocks new requests, including saved video and poster URLs. It cannot stop a response already in progress or erase downloaded copies. Switching back on restores the same link. Delete and share a new copy if a link leaks.

## Docker setup

Use a dedicated hostname, a server with Docker Compose v2 and a host installation of Caddy. Run the commands from the share-server directory. Keep this directory outside any web root.

1. **Copy the example settings file:**

   ```bash
   umask 077
   cp .env.example .env
   chmod 600 .env
   ```

2. **Generate a strong secret** (32+ characters):

   ```bash
   openssl rand -base64 32
   ```

3. **Edit `.env`** and fill in at least `STUDIO_API_SECRET` and `PUBLIC_URL` (for example `https://videos.example.com`). Replace or clear the example display name. Set `TRUST_PROXY=true` only for the single-proxy setup below. Keep the secret out of chat, shell history and version control.

4. **Start the server:**

   ```bash
   docker compose up -d --build
   ```

5. **Check that it is healthy:**

   ```bash
   curl http://127.0.0.1:3000/health
   ```

   You should see `{"ok":true,"storage":"disk"}`.

6. **Put HTTPS in front** (see below), then **connect the Glacier Studio recorder** on your computer by putting the same secret into `~/.config/studio.env` (or whatever `secretFile` your recorder config points to):

   ```env
   STUDIO_API_SECRET=paste-the-same-secret-here
   ```

   Set `shareServer` to `https://videos.example.com` in `recorder/studio.config.json`.

   Restrict the recorder settings file to your account. Restart Glacier Studio, share a disposable clip, seek in it, then switch it off and verify the link fails in a fresh private window before sharing sensitive footage.

## Running without Docker

Requires **Node.js 22.13+ or 24 LTS** (zero packages to install):

```bash
umask 077
cp .env.example .env
# Edit .env with your STUDIO_API_SECRET and PUBLIC_URL
node src/server.js
```

Start it from inside `share-server/`, because it reads `.env` from the current folder. On Windows, this PowerShell makes `.env` with a new secret and doesn't show it:

```powershell
$b = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
$s = [Convert]::ToBase64String($b)
$t = (Get-Content .env.example -Raw) -replace '(?m)^STUDIO_API_SECRET=.*$', "STUDIO_API_SECRET=$s"
[IO.File]::WriteAllText("$PWD\.env", $t)
```

To try it on one computer, set `PUBLIC_URL=http://127.0.0.1:3000`. Plain HTTP works only on that computer. Use HTTPS for everything else.

Use an unprivileged account and a private local data directory. Follow the same HTTPS steps as above. Run it as a background service with `systemd` on Linux or `launchd` on macOS.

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
| `TRUST_PROXY` | No | `false` | Enable only with a trusted proxy that sets the client IP. |
| `HOST` | No | `127.0.0.1` | Network interface to bind. |
| `PORT` | No | `3000` | Port to listen on. |
| `S3_ENDPOINT` | If `s3` | — | S3 API endpoint, e.g. `https://s3.us-east-1.amazonaws.com` or `https://acct.r2.cloudflarestorage.com`. |
| `S3_BUCKET` | If `s3` | — | Private bucket name. Keep all public access disabled. |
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

1. Point the hostname's DNS records at the server. Allow inbound TCP 80 and 443. Keep 3000 blocked externally. Leave the Compose port mapping on loopback.
2. Replace the example hostname above and in `PUBLIC_URL` with your own. Use HTTPS in `PUBLIC_URL`, without a path. Save the block in the host Caddyfile, typically `/etc/caddy/Caddyfile`. Start or reload Caddy. On a systemd host with Caddy running, use `sudo systemctl reload caddy`.
3. From another device check `https://videos.example.com/health` with your hostname. Require a valid certificate. Never send the recorder secret over HTTP or bypass certificate warnings.

Use one trusted proxy, with no direct access to the app. With proxy trust enabled, rate limits use the rightmost X-Forwarded-For address. Have the proxy overwrite this header with the client address. Disable caching, access logs and URL tracing. Restrict and check error logs too. Paths and query strings contain private links and signatures. Avoid logging Authorization headers, request bodies or environment variables.

Both disk and S3 stream through the proxy. Preserve Content-Length, Range and response headers. For nginx, disable request and response buffering, set a sufficient body limit (e.g. `client_max_body_size 5120m;`) and set `proxy_set_header X-Forwarded-For $remote_addr;`. Set connection and bandwidth limits at the edge for your host.

## Storage and recovery

Run **one process per local data directory**. SQLite uses an exclusive lock. A directory is tied to its disk or S3 location. Use a fresh directory for a different backend. Changing the setting does not migrate data.

- PUT requires Content-Length. Each file has a size limit, with a 10 MiB poster limit. Disk uploads reserve space for concurrent writes and leave a 64 MiB margin at admission. This is no total quota. Monitor free space, database growth and storage costs. Leave room for both the original and its replacement. Free space promptly after a 507 or failed write.
- Interrupted disk staging files are removed at startup. Unfinished uploads stay associated with the video until replaced or deleted. Retry via the recorder. A 409 can mean another upload or completion is active.
- Deletion removes access before physical cleanup. HTTP 202 means files remain queued. The server retries at startup and every minute. If cleanup warnings persist, check space, connectivity and permissions. Keep the database until cleanup succeeds. Expiry and switch-off alone retain files.
- For S3, use a dedicated private bucket, a regional HTTPS endpoint and restricted credentials for object read, write and delete under `studio/`. Allow missing objects to return 404 (AWS can require ListBucket permission). Test posting, seeking, replacing and deleting. Versioning, retention policies and backups can retain deleted copies. Configure retention separately. Plan for server bandwidth in both directions.

## Backups

Stop writes before copying the entire data directory, including SQLite side files, disk objects and the cleanup queue. Back up S3 separately at the same point in time. With Compose, copy from the stopped container to a private location outside the checkout.

```bash
umask 077
backup="$HOME/studio-backup-$(date +%Y%m%d-%H%M%S)"
mkdir "$backup" && docker compose stop &&
  docker compose cp share-server:/data/. "$backup/"
docker compose start
```

Check the copy succeeded, encrypt it and restrict access. Keep settings separately. Without Docker, stop the service and copy all of `DATA_DIR`. Test restores in isolation with a matching storage copy. Restoring old data can reactivate revoked links or replay queued deletions.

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

The recorder tests run when a sibling recorder directory is present or `STUDIO_RECORDER_DIR` points to the recorder source. They require Python, ffmpeg and ffprobe. Otherwise the recorder suite skips. It uses temporary copies and a local S3 emulator.


```bash
npm test
```

## License

MIT — see [LICENSE](LICENSE).
