# open-slime

Deployment files for Slime, a personal assistant that runs on [OpenClaw](https://github.com/openclaw/openclaw) with Docker Compose.

This repository does not contain OpenClaw's source. The gateway runs the image that the OpenClaw project publishes, pinned by version, plus a small layer of command-line tools.

## Layout

| Path | Purpose |
|---|---|
| `docker-compose.yml` | Upstream OpenClaw's compose file for the pinned version, unchanged. |
| `docker-compose.override.yml` | Everything specific to this deployment. The pinned version is at the top. |
| `services/gateway-image/` | Image layer: the published OpenClaw image plus command-line tools. |
| `services/email-api/` | Sidecar that holds the mailbox credentials and exposes a small HTTP API. |
| `services/kroger-api/` | Sidecar that holds the Kroger credentials. It can search and add to a cart. |
| `services/drive-api/` | Sidecar that holds the bot's Google login. It can upload to Google Drive and organize files. |
| `nginx/` | Proxies that hold the Anthropic and Brave keys. |
| `skills/` | Custom skills for the agent. |
| `oc` | Helper for common compose commands. |

## Secrets

Secrets live in git-ignored env files next to the compose files. `.env.example` lists the variable names.

The gateway container never receives the Anthropic or Brave keys. It sends placeholders, and the proxies in `nginx/` insert the real keys. Credentials for mail, Kroger and Google Drive stay inside their sidecars.

## Run

```bash
docker compose build openclaw-gateway
docker compose up -d openclaw-gateway
```

All published ports listen on `127.0.0.1` only.

## Upgrade OpenClaw

1. Read upstream's update guide. Old installations need intermediate versions.
2. Stop the gateway and copy the config directory to a safe place.
3. Change the two version values at the top of `docker-compose.override.yml`.
4. Replace `docker-compose.yml` with upstream's file for that version.
5. Build the image: `docker compose build openclaw-gateway`.
6. Run the migrations with the gateway stopped:
   `docker compose run --rm -T --no-deps --entrypoint node openclaw-gateway dist/index.js doctor --fix`
7. Start the gateway: `docker compose up -d openclaw-gateway`.

A migrated state directory does not work with an older version. Rolling back means restoring the copy from step 2.
